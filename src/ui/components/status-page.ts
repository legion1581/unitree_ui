import { cloudApi, isG1Family, isExplorerFamily, isQuadruped, type RobotFamily } from '../../api/unitree-cloud';

export interface SystemInfo {
  /** Connection mode (STA-L, STA-T, AP, ...). */
  mode?: string;
  /** Robot IP, when connected via Local. */
  ip?: string;
  /** Cloud-bound serial number, when connected via Remote. */
  serialNumber?: string;
  /** Firmware-reported hardware version. Optional — populated by a
   *  bashrunner request (BaseRunner.GET_HARDWARE_VERSION) on G1; not
   *  yet implemented in this client. */
  hardwareVersion?: string;
  /** Firmware-reported software version (BaseRunner.GET_SOFTWARE_VERSION). */
  softwareVersion?: string;
}

export interface RobotStatus {
  batteryPercent: number;
  batteryCurrent: number;
  batteryVoltage: number;       // Go2: voltage; G1: pack_voltage
  batteryCycles: number;
  batteryTemp: number;          // Go2 / fallback: temps[0]
  // G1-specific bms_state fields. All optional so Go2 stays unaffected.
  batteryTemps?: number[];      // bms_state.temps — array of cell/MOS/RES temps
  batteryBatVoltage?: number;   // bms_state.bat_voltage — single-cell pack voltage
  batteryPackVoltage?: number;  // bms_state.pack_voltage — total pack voltage
  /** As2 second pack (rt/lf/secondary_bmsstate). voltage in mV. */
  battery2?: { percent: number; current: number; voltage: number; cycles: number; temp: number };
  motorStates: Array<{
    q: number; dq: number; tau: number; temp: number; lost: number;
    /** G1 extras: temperature[0]=casing, temperature[1]=winding. */
    temperature?: number[];
    /** G1 extras: reserve[0]=accumulated loss, reserve[1]=comm quality raw,
     *  reserve[2]=error code (combined with motorstate). */
    reserve?: number[];
    /** G1 extras: motor state / error indicator. */
    motorstate?: number;
  }>;
  networkType: string;
  footForce: number[];
  imuTemp: number;
  // G1 ships two IMUs in rt/lf/lowstate_doubleimu: torso ("Body") and
  // pelvis ("Crotch"). Both optional so Go2's single-IMU shape is unaffected.
  bodyImu?: { rpy: [number, number, number]; temp: number };
  crotchImu?: { rpy: [number, number, number]; temp: number };
  mode: number;
  gaitType: number;
  position: number[];
  velocity: number[];
  firmwareVersion: string;
  // Filled from the bashrunner correlated-response handler
  // (get_hardware_version.sh / get_software_version.sh / get_ip_address.sh).
  hardwareVersion?: string;
  softwareVersion?: string;
  ipAddress?: string;
  /** G1 machine/robot type number (rt/api/robot_type_service, api 1001). */
  machineType?: number;
  motionMode: string;
  lidarState: string;
  selfTestResults: string[];
}

// Motor name layouts. The Go2 quadruped publishes 12 joints; the G1
// humanoid publishes 29 (12 legs + 3 waist + 14 arms in the lowstate
// motorStates array, matching the joint order of g1_29dof.urdf).
// If a future firmware exposes more motors than we have names for, the
// fallback "M<N>" label keeps the row legible.
const MOTOR_NAMES_GO2 = [
  'FR Hip', 'FR Thigh', 'FR Calf',
  'FL Hip', 'FL Thigh', 'FL Calf',
  'RR Hip', 'RR Thigh', 'RR Calf',
  'RL Hip', 'RL Thigh', 'RL Calf',
];
const MOTOR_NAMES_G1 = [
  'L Hip P', 'L Hip R', 'L Hip Y', 'L Knee', 'L Ank P', 'L Ank R',
  'R Hip P', 'R Hip R', 'R Hip Y', 'R Knee', 'R Ank P', 'R Ank R',
  'Waist Y', 'Waist R', 'Waist P',
  'L Sho P', 'L Sho R', 'L Sho Y', 'L Elbow', 'L Wri R', 'L Wri P', 'L Wri Y',
  'R Sho P', 'R Sho R', 'R Sho Y', 'R Elbow', 'R Wri R', 'R Wri P', 'R Wri Y',
];
// H2: 31 joints. Same leg / waist / arm order as G1 except the ankle pair is
// roll-then-pitch, plus head pitch / yaw at 29 / 30.
const MOTOR_NAMES_H2 = [
  'L Hip P', 'L Hip R', 'L Hip Y', 'L Knee', 'L Ank R', 'L Ank P',
  'R Hip P', 'R Hip R', 'R Hip Y', 'R Knee', 'R Ank R', 'R Ank P',
  'Waist Y', 'Waist R', 'Waist P',
  'L Sho P', 'L Sho R', 'L Sho Y', 'L Elbow', 'L Wri R', 'L Wri P', 'L Wri Y',
  'R Sho P', 'R Sho R', 'R Sho Y', 'R Elbow', 'R Wri R', 'R Wri P', 'R Wri Y',
  'Head P', 'Head Y',
];
function motorNamesFor(family: RobotFamily): string[] {
  // R1 shares the G1 motor-index → name mapping (it populates a 20-DOF
  // subset of the same 29-slot lowstate array), so it reuses MOTOR_NAMES_G1.
  // As2 uses the Go2 leg order (FR, FL, RR, RL × hip / thigh / calf).
  if (family === 'H2') return MOTOR_NAMES_H2;
  return isG1Family(family) ? MOTOR_NAMES_G1 : MOTOR_NAMES_GO2;
}
function motorName(family: RobotFamily, idx: number): string {
  return motorNamesFor(family)[idx] ?? `M${String(idx).padStart(2, '0')}`;
}

// G1 motor layout — extracted verbatim from the Explorer 1.9.3 apk's
// res/layout/include_g1_29.xml. Each row pairs a 'left' and 'right'
// callout (relative to the bg_robot image, which is the front-facing
// motor_g1_29.png — viewer's left = robot's right). y values are the
// constraintGuide_begin dip values from the source layout.
//
// Joint name comments use URDF order (matches the lowstate motor_state
// array index that the callout renders).
const G1_MOTOR_LAYOUT: Array<{ y: number; left: number | null; leftName?: string; right: number | null; rightName?: string }> = [
  { y: 55,  left: 22, leftName: 'R Sho Pitch', right: 15, rightName: 'L Sho Pitch' },
  { y: 84,  left: 23, leftName: 'R Sho Roll',  right: 16, rightName: 'L Sho Roll' },
  { y: 120, left: 24, leftName: 'R Sho Yaw',   right: 17, rightName: 'L Sho Yaw' },
  { y: 153, left: 25, leftName: 'R Elbow',     right: 18, rightName: 'L Elbow' },
  { y: 189, left: 26, leftName: 'R Wrist Roll',right: 19, rightName: 'L Wrist Roll' },
  { y: 218, left: 14, leftName: 'Waist Pitch', right: 13, rightName: 'Waist Roll' },
  { y: 248, left: 27, leftName: 'R Wrist Pitch', right: 20, rightName: 'L Wrist Pitch' },
  { y: 275, left: 28, leftName: 'R Wrist Yaw', right: 21, rightName: 'L Wrist Yaw' },
  { y: 303, left: 7,  leftName: 'R Hip Roll',  right: 1,  rightName: 'L Hip Roll' },
  { y: 330, left: 8,  leftName: 'R Hip Yaw',   right: 2,  rightName: 'L Hip Yaw' },
  { y: 361, left: 6,  leftName: 'R Hip Pitch', right: 0,  rightName: 'L Hip Pitch' },
  { y: 393, left: 9,  leftName: 'R Knee',      right: 3,  rightName: 'L Knee' },
  { y: 432, left: 10, leftName: 'R Ankle Pitch', right: 4, rightName: 'L Ankle Pitch' },
  { y: 472, left: 11, leftName: 'R Ankle Roll', right: 5, rightName: 'L Ankle Roll' },
  { y: 502, left: null, right: 12, rightName: 'Waist Yaw' },
];

// R1 motor layout — from the Explorer 2.1.2 apk's res/layout/include_r1_20.xml
// (bg image = motor_r1_20.png). R1 is a 20-DOF humanoid: 12 legs + a 4-DOF
// arm per side (shoulder P/R/Y + elbow), no waist and no wrists — so it
// populates a subset of the same 29-slot lowstate array G1 uses (indices
// 15-18 = left arm, 22-25 = right arm, 0-11 = legs). Left callouts are the
// robot's RIGHT side, right callouts its LEFT (viewer-mirrored, same
// convention as the G1 layout). y = each callout's baseline, derived from
// the source layout's chained marginTop values (28dip rows, bottom gravity)
// against the 204x484dip figure.
const R1_MOTOR_LAYOUT: Array<{ y: number; left: number | null; leftName?: string; right: number | null; rightName?: string }> = [
  { y: 68,  left: 22, leftName: 'R Sho Pitch', right: 15, rightName: 'L Sho Pitch' },
  { y: 98,  left: 23, leftName: 'R Sho Roll',  right: 16, rightName: 'L Sho Roll' },
  { y: 133, left: 24, leftName: 'R Sho Yaw',   right: 17, rightName: 'L Sho Yaw' },
  { y: 168, left: 25, leftName: 'R Elbow',     right: 18, rightName: 'L Elbow' },
  { y: 277, left: 7,  leftName: 'R Hip Roll',  right: 1,  rightName: 'L Hip Roll' },
  { y: 310, left: 8,  leftName: 'R Hip Yaw',   right: 2,  rightName: 'L Hip Yaw' },
  { y: 343, left: 6,  leftName: 'R Hip Pitch', right: 0,  rightName: 'L Hip Pitch' },
  { y: 373, left: 9,  leftName: 'R Knee',      right: 3,  rightName: 'L Knee' },
  { y: 408, left: 10, leftName: 'R Ankle Pitch', right: 4, rightName: 'L Ankle Pitch' },
  { y: 443, left: 11, leftName: 'R Ankle Roll', right: 5, rightName: 'L Ankle Roll' },
];

// H2 motor layout — from the Explorer 2.2.0 apk's res/layout/include_h2.xml
// (bg image = motor_h2.png, 300 dp wide, 1055:2252). Callouts are 25 dp rows
// with bottom gravity chained by marginTop; y = each row's bottom edge, scaled
// by 0.8 to the 240 px figure drawn here. Left callouts are the robot's RIGHT
// side (viewer-mirrored); the right column also carries the head (30 / 29)
// at the top and the waist (13 / 12 / 14) at the bottom, as in the app.
const H2_SCALE = 0.8;
const H2_RIGHT: Array<[number, number]> = [
  [30, 58], [29, 90], [16, 115], [15, 140], [17, 165], [18, 192], [19, 222], [20, 247], [21, 272],
  [1, 297], [2, 322], [0, 350], [3, 375], [5, 472], [4, 497], [13, 522], [12, 547], [14, 574],
];
const H2_LEFT: Array<[number, number]> = [
  [23, 113], [22, 138], [24, 163], [25, 188], [26, 221], [27, 246], [28, 271],
  [7, 296], [8, 328], [6, 353], [9, 378], [11, 475], [10, 500],
];
const H2_MOTOR_LAYOUT: Array<{ y: number; left: number | null; leftName?: string; right: number | null; rightName?: string }> = [
  ...H2_RIGHT.map(([idx, y]) => ({ y: Math.round(y * H2_SCALE), left: null, right: idx, rightName: MOTOR_NAMES_H2[idx] })),
  ...H2_LEFT.map(([idx, y]) => ({ y: Math.round(y * H2_SCALE), left: idx, leftName: MOTOR_NAMES_H2[idx], right: null })),
];

/** Render a per-motor metric value to a short label. Mirrors the
 *  switch in BaseInfoViewModel.kt:415. */
function formatG1MotorMetric(m: RobotStatus['motorStates'][number], metricIdx: number): string {
  switch (metricIdx) {
    case 0: { // Comm Quality (reserve[1] * 100 / 500, clamped 0–100)
      const r1 = m.reserve?.[1];
      if (typeof r1 !== 'number') return '—';
      const pct = Math.max(0, Math.min(100, Math.round((r1 * 100) / 500)));
      return `${pct}%`;
    }
    case 1: { // Accumulated Loss
      const r0 = m.reserve?.[0];
      return typeof r0 === 'number' ? String(r0) : '—';
    }
    case 2: { // Position (rad → deg)
      return `${(m.q * 180 / Math.PI).toFixed(1)}°`;
    }
    case 3: { // Casing temp = temperature[0]
      const t = m.temperature?.[0] ?? m.temp;
      return `${Math.round(t)}°C`;
    }
    case 4: { // Winding temp = temperature[1]
      const t = m.temperature?.[1];
      return typeof t === 'number' ? `${Math.round(t)}°C` : '—';
    }
    case 5: { // Errors — motorstate is a bitfield of error flags;
      // reserve[2] only selects WHICH error table to look up. If
      // motorstate is 0, the motor is healthy regardless of reserve[2]
      // (matches RobotStringKt.getMotorErrorsByReserve in the apk).
      const ms = m.motorstate ?? 0;
      if (ms === 0) return 'OK';
      const bits: number[] = [];
      let x = ms;
      let bit = 0;
      while (x > 0 && bit < 32) {
        if (x & 1) bits.push(bit);
        x >>>= 1;
        bit++;
      }
      return bits.length > 0 ? `e${bits.join(',')}` : `e${ms}`;
    }
    default:
      return '—';
  }
}

const MODE_NAMES: Record<number, string> = {
  0: 'Idle', 1: 'Balancing', 2: 'Walking', 3: 'Running',
  5: 'Stair Climbing', 6: 'Standing', 7: 'Sitting', 9: 'Damping',
};
// As2 `mode` = its FSM id (rt/lf/sportmodestate; GetState 1034 fsm_name).
const AS2_MODE_NAMES: Record<number, string> = {
  0: 'Passive', 1: 'Stand Down', 2: 'Stand Up (Lock)', 3: 'Normal Walk', 4: 'Run',
  5: 'Climb', 6: 'Left Side Gait', 7: 'Right Side Gait', 8: 'Hand Stand',
  9: 'Biped Stand', 10: 'Front Flip', 11: 'Back Flip', 12: 'Recovery',
  13: 'Base Height', 14: 'Pose', 15: 'Euler', 16: 'Greeting', 17: 'Heart',
  18: 'Content', 19: 'Dance 1', 20: 'Dance 2', 21: 'Handshake', 22: 'Stretch',
  23: 'Sit', 24: 'Front Jump', 25: 'Push Up', 26: 'Up Jump',
};
const AS2_GAIT_NAMES = ['Walk', 'Run', 'Climb'];

export class StatusPage {
  private container: HTMLElement;
  private vals: Map<string, HTMLElement> = new Map();
  private motorRows: HTMLElement[] = [];
  private motorRowsParent: HTMLElement | null = null;
  private footForceRow: HTMLElement | null = null;
  private bodyImuSection: HTMLElement | null = null;
  private crotchImuSection: HTMLElement | null = null;
  private battery2Section: HTMLElement | null = null;
  private system: SystemInfo = {};
  private lidarBody: HTMLElement | null = null;
  private built = false;
  private updateTimer = 0;
  private pendingState: RobotStatus | null = null;

  constructor(parent: HTMLElement, initialState: RobotStatus, onBack: () => void, system: SystemInfo = {}) {
    this.system = system;
    this.container = document.createElement('div');
    this.container.className = 'status-page';

    // Header
    const header = document.createElement('div');
    header.className = 'page-header';
    const backBtn = document.createElement('button');
    backBtn.className = 'page-back-btn';
    backBtn.innerHTML = `<img src="/sprites/nav-bar-left-icon.png" alt="Back" />`;
    backBtn.addEventListener('click', onBack);
    header.appendChild(backBtn);
    const title = document.createElement('h2');
    title.textContent = 'Robot Status';
    header.appendChild(title);
    this.container.appendChild(header);

    const content = document.createElement('div');
    content.className = 'page-content';
    this.buildSections(content);
    this.container.appendChild(content);
    parent.appendChild(this.container);

    this.built = true;
    this.applyState(initialState);
  }

  /** Throttled update — max ~4 updates/sec to prevent flicker. */
  update(state: RobotStatus): void {
    this.pendingState = state;
    if (this.updateTimer) return;
    this.updateTimer = window.setTimeout(() => {
      this.updateTimer = 0;
      if (this.pendingState) {
        this.applyState(this.pendingState);
        this.pendingState = null;
      }
    }, 250);
  }

  private applyState(s: RobotStatus): void {
    if (!this.built) return;

    // System — combined card (Firmware was merged in). Bashrunner-fetched
    // values (hardwareVersion / softwareVersion / ipAddress) override the
    // connection-config seeds when present.
    this.setVal('sys-family',   cloudApi.connectFamily);
    this.setVal('sys-mode',     this.system.mode || '—');
    this.setVal('sys-ip',       s.ipAddress || this.system.ip || '—');
    this.setVal('sys-sn',       this.system.serialNumber || '—');
    this.setVal('sys-firmware', s.firmwareVersion || '—');
    this.setVal('sys-hw',       s.hardwareVersion || this.system.hardwareVersion || '—');
    this.setVal('sys-sw',       s.softwareVersion || this.system.softwareVersion || '—');
    this.setVal('sys-machine-type', s.machineType !== undefined ? String(s.machineType) : '—');
    this.setVal('sys-motion',   s.motionMode || 'Unknown');

    // Battery
    const batColor = s.batteryPercent <= 33 ? '#FF3D3D' : s.batteryPercent <= 66 ? '#FCD335' : '#42CF55';
    this.setVal('bat-pct', `${s.batteryPercent}%`, batColor);
    const fill = this.vals.get('bat-fill');
    if (fill) { fill.style.width = `${s.batteryPercent}%`; fill.style.background = batColor; }
    this.setVal('bat-voltage', `${(s.batteryVoltage / 1000).toFixed(1)} V`);
    this.setVal('bat-current', `${s.batteryCurrent} mA`);
    this.setVal('bat-temp', `${s.batteryTemp}°C`);
    this.setVal('bat-cycles', `${s.batteryCycles}`);
    // G1-only extended fields (no-op when the row wasn't built)
    if (s.batteryPackVoltage !== undefined) {
      this.setVal('bat-pack-voltage', `${(s.batteryPackVoltage / 1000).toFixed(2)} V`);
    }
    if (s.batteryBatVoltage !== undefined) {
      this.setVal('bat-bat-voltage', `${(s.batteryBatVoltage / 1000).toFixed(2)} V`);
    }
    if (s.batteryTemps) {
      // Per the G1 BatteryDataViewmodel.kt index map: temps[0]=MOS,
      // temps[2]=BAT1, temps[3]=RES, temps[1] not surfaced separately.
      const labels = ['MOS', 'temp 2', 'BAT1', 'RES'];
      labels.forEach((lbl, i) => {
        const v = s.batteryTemps?.[i];
        if (v !== undefined) this.setVal(`bat-temp-${i}`, `${v}°C`);
      });
    }

    // Motors
    this.updateMotors(s);

    // Second battery pack (As2) — section stays hidden until data lands.
    if (s.battery2) {
      if (this.battery2Section) this.battery2Section.style.display = '';
      const b2 = s.battery2;
      const c2 = b2.percent <= 33 ? '#FF3D3D' : b2.percent <= 66 ? '#FCD335' : '#42CF55';
      this.setVal('bat2-pct', `${b2.percent}%`, c2);
      this.setVal('bat2-voltage', `${(b2.voltage / 1000).toFixed(2)} V`);
      this.setVal('bat2-current', `${b2.current} mA`);
      this.setVal('bat2-temp', `${b2.temp}°C`);
      this.setVal('bat2-cycles', `${b2.cycles}`);
    }

    // IMU
    const isAs2 = cloudApi.connectFamily === 'As2';
    const modeName = (isAs2 ? AS2_MODE_NAMES : MODE_NAMES)[s.mode] || `Mode ${s.mode}`;
    this.setVal('imu-mode', modeName);
    this.setVal('imu-gait', isAs2 ? (AS2_GAIT_NAMES[s.gaitType] ?? `${s.gaitType}`) : `${s.gaitType}`);
    this.setVal('imu-temp', `${s.imuTemp.toFixed(1)}°C`);
    this.setVal('imu-pos', s.position.map((v) => v.toFixed(2)).join(', '));
    this.setVal('imu-vel', s.velocity.map((v) => v.toFixed(2)).join(', '));

    // Dual IMU on G1 (Body / Crotch). The rows are only built for G1, so
    // setVal is a no-op on Go2.
    const fmtRpy = (rpy: [number, number, number]): string =>
      `R ${rpy[0].toFixed(2)}, P ${rpy[1].toFixed(2)}, Y ${rpy[2].toFixed(2)}`;
    if (s.bodyImu) {
      if (this.bodyImuSection) this.bodyImuSection.style.display = '';
      this.setVal('imu-body-rpy',  fmtRpy(s.bodyImu.rpy));
      this.setVal('imu-body-temp', `${s.bodyImu.temp.toFixed(1)}°C`);
    }
    if (s.crotchImu) {
      if (this.crotchImuSection) this.crotchImuSection.style.display = '';
      this.setVal('imu-crotch-rpy',  fmtRpy(s.crotchImu.rpy));
      this.setVal('imu-crotch-temp', `${s.crotchImu.temp.toFixed(1)}°C`);
    }

    // LiDAR
    this.updateLidar(s);

    // Connection Type — lives in the System card now.
    this.setVal('net-type', s.networkType || 'Unknown');
  }

  private setVal(id: string, text: string, color?: string): void {
    const el = this.vals.get(id);
    if (!el) return;
    if (el.textContent !== text) el.textContent = text;
    if (color) el.style.color = color;
  }

  private buildSections(content: HTMLElement): void {
    // System — single combined card with chassis identity (Family, Mode,
    // IP, SN) plus firmware/version info. Family-aware rows: Go2 only
    // surfaces a single Package Version (from get_whole_packet_version);
    // G1 splits that into Hardware + Software (driven by separate
    // bashrunner scripts the Explorer apk fires).
    const family = cloudApi.connectFamily;
    const systemRows: HTMLElement[] = [
      this.row('Family', 'sys-family'),
      this.row('Mode', 'sys-mode'),
      this.row('IP Address', 'sys-ip'),
    ];
    // SN only meaningful in Remote mode where it comes from the cloud
    // device binding. Skip the row in Local mode to avoid a permanent '-'.
    if (this.system.serialNumber) {
      systemRows.push(this.row('Serial Number', 'sys-sn'));
    }
    if (isExplorerFamily(family)) {
      systemRows.push(this.row('Hardware Version', 'sys-hw'));
      systemRows.push(this.row('Software Version', 'sys-sw'));
      systemRows.push(this.row('Machine Type', 'sys-machine-type'));
    }
    // The whole-package version script answers on the quadrupeds (Go2, As2).
    if (isQuadruped(family)) {
      systemRows.push(this.row('Package Version', 'sys-firmware'));
    }
    if (family !== 'H2') systemRows.push(this.row('Motion Mode', 'sys-motion'));
    // Robot-reported network type (4G / AP / STA-L / STA-T) — was its
    // own 'Network' card; merged here since it's a single row.
    systemRows.push(this.row('Connection Type', 'net-type'));
    content.appendChild(this.buildSection('System', systemRows));

    // Battery
    const batPctRow = this.row('Charge', 'bat-pct');
    const barTrack = document.createElement('div');
    barTrack.className = 'status-bar-track';
    const barFill = document.createElement('div');
    barFill.className = 'status-bar-fill';
    barTrack.appendChild(barFill);
    this.vals.set('bat-fill', barFill);

    const batteryRows: HTMLElement[] = [
      batPctRow, barTrack,
      this.row('Voltage', 'bat-voltage'),
      this.row('Current', 'bat-current'),
      this.row('Temperature', 'bat-temp'),
      this.row('Charge Cycles', 'bat-cycles'),
    ];
    // G1 BMS exposes more granular voltage + temperature rails. Build the
    // extra rows up front; setVal is a no-op until data lands so they
    // show '-' on a fresh G1 connection until the first bmsstate frame.
    // Field/index map mirrors com/unitree/g1/ui/battery/BatteryDataViewmodel.kt.
    if (isExplorerFamily(cloudApi.connectFamily)) {
      batteryRows.push(
        this.row('Pack Voltage', 'bat-pack-voltage'),
        this.row('Cell Voltage', 'bat-bat-voltage'),
        this.row('MOS Temp',  'bat-temp-0'),
        this.row('BAT1 Temp', 'bat-temp-2'),
        this.row('RES Temp',  'bat-temp-3'),
      );
    }
    content.appendChild(this.buildSection(family === 'As2' ? 'Battery 1' : 'Battery', batteryRows));

    // As2 carries a second pack on rt/lf/secondary_bmsstate (the Explorer's
    // A2 dual-battery view). Hidden until the first frame arrives.
    if (family === 'As2') {
      this.battery2Section = this.buildSection('Battery 2', [
        this.row('Charge', 'bat2-pct'),
        this.row('Voltage', 'bat2-voltage'),
        this.row('Current', 'bat2-current'),
        this.row('Temperature', 'bat2-temp'),
        this.row('Charge Cycles', 'bat2-cycles'),
      ]);
      this.battery2Section.style.display = 'none';
      content.appendChild(this.battery2Section);
    }

    // Motors. G1 swaps the row table for an apk-style humanoid figure
    // with 29 callouts driven by a 6-tab metric switcher (Comm Quality /
    // Acc Loss / Position / Casing °C / Winding °C / Errors). Go2 keeps
    // the dense row table that's been there since launch.
    const motorBody = document.createElement('div');
    motorBody.className = 'status-section-body';

    if (family === 'H2') {
      // H2 figure: 240 px wide (0.8 × the app's 300 dp), aspect 1055:2252.
      this.buildHumanoidMotorPanel(motorBody, {
        img: '/icons/h2/motor_humanoid_31.png',
        layout: H2_MOTOR_LAYOUT,
        imgW: 240,
        imgH: Math.round(240 * 2252 / 1055),
        slotW: 96,
      });
    } else if (isG1Family(family)) {
      const isR1 = family === 'R1';
      this.buildHumanoidMotorPanel(motorBody, {
        img: isR1 ? '/icons/r1/motor_humanoid_20.png' : '/icons/g1/motor_humanoid_29.png',
        layout: isR1 ? R1_MOTOR_LAYOUT : G1_MOTOR_LAYOUT,
        imgW: 200,
        imgH: isR1 ? 484 : 500,
      });
    } else {
      const motorHeader = document.createElement('div');
      motorHeader.className = 'status-motor-header';
      for (const label of ['Motor', 'Pos', 'Vel', 'Torque', 'Temp', 'Lost']) {
        const s = document.createElement('span');
        s.textContent = label;
        motorHeader.appendChild(s);
      }
      motorBody.appendChild(motorHeader);
      for (let i = 0; i < 12; i++) {
        const r = this.buildMotorRow(family, i);
        this.motorRows.push(r);
        motorBody.appendChild(r);
      }
      this.motorRowsParent = motorBody;
    }

    const summary = document.createElement('div');
    summary.className = 'status-summary';
    summary.appendChild(this.row('Communication Quality', 'motor-quality'));
    summary.appendChild(this.row('Max Motor Temp', 'motor-max-temp'));
    motorBody.appendChild(summary);

    // Foot-force is a quadruped concept (FR/FL/RR/RL contact). G1 publishes
    // empty footForce arrays and has dexterous hands instead — skip the
    // section entirely on humanoid families.
    if (isQuadruped(family)) {
      const footSummary = document.createElement('div');
      footSummary.className = 'status-summary';
      const footLabel = document.createElement('div');
      footLabel.className = 'status-row';
      const footLabelText = document.createElement('span');
      footLabelText.className = 'status-label';
      footLabelText.textContent = 'Foot Force';
      footLabel.appendChild(footLabelText);
      footSummary.appendChild(footLabel);
      const footHeader = document.createElement('div');
      footHeader.className = 'status-motor-header';
      footHeader.style.gridTemplateColumns = 'repeat(4,1fr)';
      for (const label of ['FR', 'FL', 'RR', 'RL']) {
        const s = document.createElement('span');
        s.textContent = label;
        footHeader.appendChild(s);
      }
      footSummary.appendChild(footHeader);
      this.footForceRow = document.createElement('div');
      this.footForceRow.className = 'status-motor-row';
      this.footForceRow.style.gridTemplateColumns = 'repeat(4,1fr)';
      for (let c = 0; c < 4; c++) {
        const cell = document.createElement('span');
        cell.textContent = '-';
        this.footForceRow.appendChild(cell);
      }
      footSummary.appendChild(this.footForceRow);
      motorBody.appendChild(footSummary);
    }

    content.appendChild(this.buildSection('Motor Data', [], motorBody));

    // IMU & Position is fed by rt/lf/sportmodestate which is a Go2-only
    // concept (the G1 webview never subscribes to it; locomotion mode +
    // gait + odom come from the arm/lowstate path instead). On G1 we
    // already surface temperature + rpy in the dedicated Body / Crotch
    // IMU sections below, so skip this section entirely.
    if (!isG1Family(family)) {
      const imuRows: HTMLElement[] = [
        this.row('Robot Mode', 'imu-mode'),
        this.row('Gait Type', 'imu-gait'),
        this.row('IMU Temperature', 'imu-temp'),
        this.row('Position (x, y, z)', 'imu-pos'),
        this.row('Velocity (x, y, z)', 'imu-vel'),
      ];
      content.appendChild(this.buildSection('IMU & Position', imuRows));
    }

    // G1 ships two IMUs. Surface them in their own section so the legacy
    // 'IMU & Position' block stays untouched for Go2. Source:
    // rt/lf/lowstate_doubleimu (parsed in app.ts handleDoubleImu).
    if (isG1Family(family)) {
      this.bodyImuSection = this.buildSection('Body IMU (Torso)', [
        this.row('Roll / Pitch / Yaw', 'imu-body-rpy'),
        this.row('Temperature', 'imu-body-temp'),
      ]);
      this.crotchImuSection = this.buildSection('Crotch IMU (Pelvis)', [
        this.row('Roll / Pitch / Yaw', 'imu-crotch-rpy'),
        this.row('Temperature', 'imu-crotch-temp'),
      ]);
      // Hidden until the first rt/lf/lowstate_doubleimu frame lands —
      // user may have selected the G1 family pill but be connected to
      // a quadruped that doesn't publish that topic.
      this.bodyImuSection.style.display = 'none';
      this.crotchImuSection.style.display = 'none';
      content.appendChild(this.bodyImuSection);
      content.appendChild(this.crotchImuSection);
    }

    // LiDAR — Go2 and As2. G1's webview doesn't surface LiDAR/SLAM UI, and
    // its lowstate doesn't carry a lidarState payload, so the section
    // would just sit on "Waiting for LiDAR state..." indefinitely. As2: an
    // add-on, so the section stays hidden until its state arrives.
    if (family === 'Go2' || family === 'As2') {
      this.lidarBody = document.createElement('div');
      this.lidarBody.className = 'status-section-body';
      const lidarWait = document.createElement('div');
      lidarWait.className = 'status-row';
      const lidarWaitLabel = document.createElement('span');
      lidarWaitLabel.className = 'status-label';
      lidarWaitLabel.textContent = 'Waiting for LiDAR state...';
      lidarWait.appendChild(lidarWaitLabel);
      this.lidarBody.appendChild(lidarWait);
      const lidarSection = this.buildSection('LiDAR', [], this.lidarBody);
      if (family === 'As2') lidarSection.style.display = 'none';
      content.appendChild(lidarSection);
    }
  }

  private buildSection(title: string, children: HTMLElement[], customBody?: HTMLElement): HTMLElement {
    const section = document.createElement('div');
    section.className = 'status-section';
    const heading = document.createElement('div');
    heading.className = 'status-section-title';
    heading.textContent = title;
    section.appendChild(heading);

    if (customBody) {
      section.appendChild(customBody);
    } else {
      const body = document.createElement('div');
      body.className = 'status-section-body';
      for (const child of children) body.appendChild(child);
      section.appendChild(body);
    }
    return section;
  }

  private row(label: string, valId: string): HTMLElement {
    const r = document.createElement('div');
    r.className = 'status-row';
    const lbl = document.createElement('span');
    lbl.className = 'status-label';
    lbl.textContent = label;
    const val = document.createElement('span');
    val.className = 'status-value';
    val.textContent = '-';
    r.appendChild(lbl);
    r.appendChild(val);
    this.vals.set(valId, val);
    return r;
  }

  // ── G1 humanoid motor panel ─────────────────────────────────────────
  // Modeled after BaseInfoActivity.kt. Six metrics map to motor_state
  // fields per BaseInfoViewModel.kt:415:
  //   0 Comm Quality  : reserve[1] * 100 / 500 clamped to [0,100], '%'
  //   1 Acc Loss      : reserve[0] (raw count)
  //   2 Location      : toDegrees(q), 2dp, '°'
  //   3 Casing  Temp  : temperature[0] '°C'
  //   4 Winding Temp  : temperature[1] '°C'
  //   5 Errors        : motorstate + reserve[2] flags
  private g1MetricIdx = 0;
  private g1Callouts: Array<{ el: HTMLElement; idx: number }> = [];
  private g1MetricTabs: HTMLButtonElement[] = [];
  private lastMotorStates: RobotStatus['motorStates'] = [];

  private buildHumanoidMotorPanel(
    parent: HTMLElement,
    figureOpts: {
      img: string;
      layout: Array<{ y: number; left: number | null; leftName?: string; right: number | null; rightName?: string }>;
      imgW: number;
      imgH: number;
      /** Callout column width (default 70). H2 uses wider columns: its
       *  callouts are taller-stacked and carry longer values. */
      slotW?: number;
    },
  ): void {
    // Metric switcher tabs
    const tabRow = document.createElement('div');
    tabRow.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap;margin:4px 0 10px;';
    const labels = ['Comm Quality', 'Acc Loss', 'Position', 'Casing °C', 'Winding °C', 'Errors'];
    labels.forEach((lbl, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = lbl;
      btn.dataset.metricId = String(i);
      btn.style.cssText = `flex:1;min-width:78px;padding:5px 6px;font-size:10px;font-weight:600;letter-spacing:0.4px;border:1px solid #2a2d35;border-radius:5px;cursor:pointer;background:${i === this.g1MetricIdx ? '#4fc3f7' : 'transparent'};color:${i === this.g1MetricIdx ? '#000' : '#888'};transition:background 0.12s,color 0.12s;`;
      btn.addEventListener('click', () => {
        this.g1MetricIdx = i;
        for (const t of this.g1MetricTabs) {
          const active = t.dataset.metricId === String(i);
          t.style.background = active ? '#4fc3f7' : 'transparent';
          t.style.color = active ? '#000' : '#888';
        }
        this.updateG1MotorPanel(this.lastMotorStates);
      });
      this.g1MetricTabs.push(btn);
      tabRow.appendChild(btn);
    });
    parent.appendChild(tabRow);

    // Humanoid figure: the actual PNG from the apk, scaled to the same
    // dp box the source layout draws it at (G1: motor_g1_29.png at
    // 201x503dp from include_g1_29.xml; R1: motor_r1_20.png at 204x484dp
    // from include_r1_20.xml). Callouts overlay on each side at the y
    // baselines carried in the layout table.
    const { img: imgSrc, layout, imgW: IMG_W, imgH: IMG_H } = figureOpts;
    const SLOT_W = figureOpts.slotW ?? 70; // width of one callout column
    const TOTAL_W = IMG_W + 2 * SLOT_W;
    const TOTAL_H = IMG_H + 30; // a little extra so the bottom-most row fits

    const figure = document.createElement('div');
    figure.style.cssText = `position:relative;width:${TOTAL_W}px;height:${TOTAL_H}px;margin:0 auto;`;

    const img = document.createElement('img');
    img.src = imgSrc;
    img.alt = 'Humanoid motors';
    img.style.cssText = `position:absolute;left:${SLOT_W}px;top:0;width:${IMG_W}px;height:${IMG_H}px;`;
    figure.appendChild(img);

    this.g1Callouts = [];
    const makeCallout = (idx: number, name: string, side: 'left' | 'right', y: number): HTMLElement => {
      const box = document.createElement('div');
      const x = side === 'left' ? 0 : SLOT_W + IMG_W;
      box.style.cssText = `position:absolute;width:${SLOT_W}px;left:${x}px;top:${y - 12}px;text-align:${side === 'left' ? 'right' : 'left'};font-size:11px;font-family:monospace;padding:0 6px;box-sizing:border-box;`;
      box.className = 'g1-motor-callout';
      box.title = name;
      box.innerHTML = `<div data-motor-val>—</div>`;
      figure.appendChild(box);
      this.g1Callouts.push({ el: box, idx });
      return box;
    };
    for (const row of layout) {
      if (row.left !== null) makeCallout(row.left, row.leftName ?? `M${row.left}`, 'left', row.y);
      if (row.right !== null) makeCallout(row.right, row.rightName ?? `M${row.right}`, 'right', row.y);
    }
    parent.appendChild(figure);
  }

  private esc(s: string): string {
    const el = document.createElement('span');
    el.textContent = s;
    return el.innerHTML;
  }

  private updateG1MotorPanel(states: RobotStatus['motorStates']): void {
    if (this.g1Callouts.length === 0) return;
    for (const { el, idx } of this.g1Callouts) {
      const m = states[idx];
      const valEl = el.querySelector('[data-motor-val]') as HTMLElement | null;
      if (!valEl) continue;
      if (!m) { valEl.textContent = '—'; continue; }
      valEl.textContent = formatG1MotorMetric(m, this.g1MetricIdx);
    }
  }

  private buildMotorRow(family: RobotFamily, idx: number): HTMLElement {
    const r = document.createElement('div');
    r.className = 'status-motor-row';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'motor-name';
    nameSpan.textContent = motorName(family, idx);
    r.appendChild(nameSpan);
    for (let c = 0; c < 5; c++) {
      const cell = document.createElement('span');
      cell.textContent = '-';
      r.appendChild(cell);
    }
    return r;
  }

  private ensureMotorRows(count: number): void {
    if (!this.motorRowsParent || count <= this.motorRows.length) return;
    const family = cloudApi.connectFamily;
    // Insert new rows just before the summary block (last child of the body)
    // so the summary stays at the bottom.
    const summaryAnchor = this.motorRowsParent.querySelector('.status-summary');
    for (let i = this.motorRows.length; i < count; i++) {
      const r = this.buildMotorRow(family, i);
      this.motorRows.push(r);
      if (summaryAnchor) this.motorRowsParent.insertBefore(r, summaryAnchor);
      else this.motorRowsParent.appendChild(r);
    }
  }

  private updateMotors(s: RobotStatus): void {
    if (s.motorStates.length === 0) return;

    // G1: update humanoid callouts. Summary (Comm Quality / Max Motor Temp)
    // is still computed from the same per-motor data below.
    this.lastMotorStates = s.motorStates;
    if (this.g1Callouts.length > 0) {
      this.updateG1MotorPanel(s.motorStates);
      let totalLost = 0;
      let maxTemp = 0;
      for (const m of s.motorStates) {
        totalLost += m.lost ?? 0;
        const t = m.temperature ? Math.max(...m.temperature) : m.temp;
        if (t > maxTemp) maxTemp = t;
      }
      this.setVal('motor-quality', totalLost === 0 ? 'Good' : `${totalLost} lost`,
        totalLost > 0 ? '#FF3D3D' : '#42CF55');
      this.setVal('motor-max-temp', `${maxTemp}°C`,
        maxTemp > 70 ? '#FF3D3D' : maxTemp > 50 ? '#FCD335' : '#42CF55');
      return;
    }

    this.ensureMotorRows(s.motorStates.length);

    let totalLost = 0;
    let maxTemp = 0;

    s.motorStates.forEach((m, i) => {
      const row = this.motorRows[i];
      if (!row) return;
      const cells = row.children;
      // cells: [name, pos, vel, torque, temp, lost]
      cells[1].textContent = (m.q ?? 0).toFixed(2);
      cells[2].textContent = (m.dq ?? 0).toFixed(1);
      cells[3].textContent = (m.tau ?? 0).toFixed(1);
      const temp = m.temp ?? 0;
      const tempColor = temp > 70 ? '#FF3D3D' : temp > 50 ? '#FCD335' : '#42CF55';
      (cells[4] as HTMLElement).textContent = `${temp}°`;
      (cells[4] as HTMLElement).style.color = tempColor;
      const lost = m.lost ?? 0;
      const lostColor = lost > 0 ? '#FF3D3D' : '#42CF55';
      (cells[5] as HTMLElement).textContent = `${lost}`;
      (cells[5] as HTMLElement).style.color = lostColor;
      totalLost += lost;
      if (temp > maxTemp) maxTemp = temp;
    });

    const qualColor = totalLost > 0 ? '#FF3D3D' : '#42CF55';
    this.setVal('motor-quality', totalLost === 0 ? 'Good' : `${totalLost} lost`, qualColor);
    const maxTempColor = maxTemp > 70 ? '#FF3D3D' : maxTemp > 50 ? '#FCD335' : '#42CF55';
    this.setVal('motor-max-temp', `${maxTemp}°C`, maxTempColor);

    if (s.footForce.length > 0 && this.footForceRow) {
      const cells = this.footForceRow.children;
      s.footForce.forEach((f, i) => {
        if (cells[i]) cells[i].textContent = `${f}`;
      });
    }
  }

  private lidarKeys: string[] = [];

  private updateLidar(s: RobotStatus): void {
    if (!this.lidarBody) return;
    if (!s.lidarState) return;

    try {
      const lidar = JSON.parse(s.lidarState) as Record<string, unknown>;
      const keys = Object.keys(lidar);

      // Only add new rows if keys changed — never remove/rebuild existing DOM
      if (keys.length !== this.lidarKeys.length || keys.some((k, i) => k !== this.lidarKeys[i])) {
        // Clear the "Waiting..." placeholder on first data
        if (this.lidarKeys.length === 0) {
          if (this.lidarBody.parentElement) this.lidarBody.parentElement.style.display = '';
          this.lidarBody.innerHTML = '';
        }
        // Add rows for any new keys
        for (const key of keys) {
          if (!this.vals.has(`lidar-${key}`)) {
            const r = this.row(this.formatKey(key), `lidar-${key}`);
            this.lidarBody.appendChild(r);
          }
        }
        this.lidarKeys = keys;
      }

      // Update values only
      for (const [key, value] of Object.entries(lidar)) {
        this.setVal(`lidar-${key}`, String(value));
      }
    } catch { /* ignore */ }
  }

  private formatKey(key: string): string {
    return key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
}
