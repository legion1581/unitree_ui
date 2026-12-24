/**
 * Go2 Calibration page — Body (joint) + IMU calibration, and Payload Configuration.
 *
 * A faithful port of the Unitree Go app v2.0.0 calibration screens
 * (`com.unitree.doggo2.ui.activity.standardLeg.StandardLegActivity` and
 * `…standardImu.StandardImuActivity`). Same step sequence, same on-screen
 * copy, and the same sketch images (`public/calib/leg_standard_1..5.png`,
 * `ic_imu_dog.png`, lifted from the app's `drawable-xxhdpi`).
 *
 * Wire protocol (see the app's WebEventServiceImpl + BaseRunner):
 *   - Every flow first releases the motors via motion_switcher RELEASE_MOTION
 *     (api_id 1003), dropping the robot to zero torque.
 *   - Each calibration step then runs a firmware shell script over
 *     bashrunner (api_id 1001, parameter {"script":"<name>.sh"}).
 *   - A step succeeds when its response carries header.status.code == 0.
 *
 * The scripts themselves live on the robot's firmware; this page only
 * drives their invocation in the app's order. Both flows require a
 * power-cycle to take effect — the success screen says so, matching the app.
 *
 * Payload Configuration (the app's `configSetting.LoadActivity`): mass, centre
 * of mass and inertia of an added payload, stored by the robot's config_service
 * as `sport_payload_json` (rt/api/config: GET_CONFIG 1002, SET_CONFIG 1001,
 * parameter {"name","content"}; content is the JSON the app writes). Code 8202 on
 * GET = nothing stored yet. The sport service reads it at start, so a restart applies it.
 *
 * G1 (Unitree Explorer 2.3.0, `com.unitree.g1.ui.standard`, firmware >= 1.4.6): Full-Body calibration
 * (StandardAutoMotorActivity + BodyAutoViewModel), Limb-Specific calibration (LimbActivity) and IMU
 * calibration (StandardImuActivity + ImuModel). Same robot-side scripts as R1; the joint masks use G1's
 * slot numbering (23-DOF vs 29-DOF from lowstate mode_machine), and body / limb success zeroes
 * joint_offset_json (35 values) before reopening ai_sport. Pictures in `public/calib/g1/`.
 *
 * R1 (Unitree Explorer 2.3.0, `com.unitree.r1.ui.standard`): Body calibration
 * (R1StandardMotorActivity + BodyAutoViewModel), Limb calibration (R1LimbActivity)
 * and IMU calibration (R1StandardImuActivity + R1ImuModel), with the app's per-body
 * pictures (`public/calib/r1/`). The body variant is lowstate `mode_machine`
 * (1 = 26-DOF, 2 = 20-DOF, 3/4 = R1A; R1A has no IMU calibration). R1 is not a
 * "basic API" robot in the app (CommonUtilsKt.isBasicApi), so it takes the script path:
 *   - release motion, then `demarcate_zerotorque.sh`
 *   - Body: optional assisted move (basic_demarcate 1001 {"mode":"auxiliarycali","data":"0"}),
 *     then `basic_motorcali_motorcali.sh`; code 0 or 255 = success, then joint_offset_json is
 *     zeroed (and on 0, robot_state 1001 {"name":"ai_sport","switch":1} restarts motion)
 *   - Limb: `basic_motorcali_partmotorcali.sh <joint bitmask>`
 *   - IMU: `demarcate_imucalibration.sh`, then imu_offset_json / secondaryimu_offset_json zeroed.
 *
 * As2 (Unitree Explorer 2.3.0, `com.unitree.a2.ui.standard`): Motor calibration (A2LegActivity) and IMU
 * calibration (A2ImuActivity), opened from the app's robot info page. Same scripts as G1; the assisted move
 * is the second button on Step Two and leads to Step Three. Success zeroes joint_offset_json (motor) or both
 * IMU offsets (IMU) and asks for a restart; the app doesn't reopen motion. Pictures in `public/calib/as2/`.
 *
 * H2 (Unitree Explorer 2.3.0, `com.unitree.h2.ui.standard`, opened from H2InfoActivity): Limb calibration
 * (H2LimbActivity: arms, legs, waist, Head_PITCH, Head_YAW) and IMU calibration (H2StandardImuActivity), plus
 * Body calibration (H2StandardMotorActivity), which the consumer app only shows in factory / user-test builds.
 * H2 is not a "basic API" robot either, so it takes the same script path as R1 (release, zero torque,
 * motorcali / partmotorcali <mask>, imucalibration). Pictures in `public/calib/h2/`.
 */

/** One IMU reading: roll / pitch / yaw in radians and temperature in °C. */
export interface ImuReading {
  rpy: number[];
  temp?: number;
}

/** Result of a calibration command: ok, or a human message for the failure. */
export interface CalibrationCallbacks {
  /** Which robot's calibration to show. Default Go2. */
  family?: 'Go2' | 'R1' | 'G1' | 'As2' | 'H2';
  onBack: () => void;
  /** Fire motion_switcher RELEASE_MOTION (api_id 1003). Resolves true on code==0. */
  releaseMotion: () => Promise<boolean>;
  /** Fire a bashrunner script line. Resolves true on code==0. */
  runScript: (scriptLine: string) => Promise<boolean>;
  /** Read a config_service entry (GET_CONFIG). code -1 = no answer. */
  getConfig: (name: string) => Promise<ConfigResult>;
  /** Write a config_service entry (SET_CONFIG); content is a JSON string. */
  setConfig: (name: string, content: string) => Promise<ConfigResult>;
  /** True while the WebRTC data channel is connected. */
  isConnected: () => boolean;
  /** R1: fire a bashrunner script line and hand back the response code (-1 = no answer). */
  runScriptCode?: (scriptLine: string, timeoutMs?: number) => Promise<ConfigResult>;
  /** R1: send a request on an rt/api/<service>/request topic; param is JSON-encoded. */
  request?: (topic: string, apiId: number, param: unknown, timeoutMs?: number) => Promise<ConfigResult>;
  /** R1: body variant from lowstate mode_machine, null until a lowstate frame arrives. */
  machineType?: () => number | null;
  /** R1: latest Body (rt/lf/secondary_imu) and Crotch (lowstate imu_state) IMU readings. */
  imu?: () => { body: ImuReading | null; crotch: ImuReading | null };
}

/** A config_service response: status code (-1 = timeout / not sent) and data. */
export interface ConfigResult {
  code: number;
  data?: unknown;
}

/** One action in a step's sequence: a thunk plus the message to show if it fails.
 *  run may resolve a string instead of false to give a more specific failure message. */
interface CmdStep {
  run: () => Promise<boolean | string>;
  err: string;
}

/** A visible panel in a flow: image + copy + the button that advances it. */
interface Panel {
  /** Step chip label, e.g. "Step 1". Empty = no chip (transition / IMU). */
  label: string;
  image: string;
  /** Top tip shown above the image (app's `*_tip` string). Optional. */
  tip?: string;
  /** Main instruction under the image. */
  text: string;
  /** Button caption, e.g. "Calibrate", "Next", "Save". */
  button: string;
  /** Pose-check question shown in the page before running (IMU). Optional. */
  confirm?: string;
  /** Commands to run in order when the button is pressed. Empty = local advance. */
  cmds: CmdStep[];
  /** When true, success of this panel ends the flow (shows the success screen). */
  terminal?: boolean;
  /** A second button that goes to another panel: without a command (R1 "Manual Calibration"), or after its
   *  own in-page confirm and commands (As2 "Assisted Calibration"). */
  secondary?: { button: string; next: number; confirm?: string; cmds?: CmdStep[] };
  /** Live IMU readout under the image: Body + Crotch (R1 / G1), or 'body' alone (As2). */
  liveImu?: boolean | 'body';
  /** Commands run after a terminal panel succeeds; their failures don't fail the flow. */
  after?: () => Promise<void>;
}

/** A calibration flow: its title, panels and the success screen's description. */
interface Flow {
  title: string;
  panels: Panel[];
  successDesc: string;
}

/** R1 limbs, as the app's limb list names them, with the joints each one calibrates. */
const R1_LIMBS: { name: string; joints: number[] }[] = [
  { name: 'Left Arm', joints: [15, 16, 17, 18, 19] },
  { name: 'Right Arm', joints: [22, 23, 24, 25, 26] },
  { name: 'Left Leg', joints: [0, 1, 2, 3, 4, 5] },
  { name: 'Right Leg', joints: [6, 7, 8, 9, 10, 11] },
  { name: 'Waist', joints: [12, 13, 14] },
  { name: 'Head_PITCH', joints: [29] },
];

/** G1 limbs in the app's limb list order, with their 23-DOF and 29-DOF joints (G1LimbConfig / LimbActivity). */
const G1_LIMBS: { name: string; img: string; j23: number[]; j29: number[] }[] = [
  { name: 'Left Arm', img: 'arm_left', j23: [15, 16, 17, 18, 19], j29: [15, 16, 17, 18, 19, 20, 21] },
  { name: 'Right Arm', img: 'arm_right', j23: [22, 23, 24, 25, 26], j29: [22, 23, 24, 25, 26, 27, 28] },
  { name: 'Left Leg', img: 'leg_left', j23: [0, 1, 2, 3, 4, 5], j29: [0, 1, 2, 3, 4, 5] },
  { name: 'Right Leg', img: 'leg_right', j23: [6, 7, 8, 9, 10, 11], j29: [6, 7, 8, 9, 10, 11] },
  { name: 'Waist', img: 'waist', j23: [12], j29: [12, 13, 14] },
];

/** H2 limbs in the app's list order (H2InfoActivity), their picture, Step Two text and joints (H2LimbActivity). */
const H2_LEG_TIP =
  'Ensure the tool is aligned with the calibration marks, as shown.\n\n' +
  '● Align Motor 0 line with the hip calibration line.\n' +
  '● Install the tool at Motor 1, aligning it with the mark.\n' +
  "● Align Motor 2 with Joint 1's calibration line.\n" +
  '● Push Knee Joint 3 forward until it locks.\n' +
  '● Use the tool to lock Ankle Joints 4 & 5 into place.';
const H2_ARM_TIP = 'Facing the robot, place the highlighted parts to the limit positions of each motor as shown in the diagram.';
const H2_LIMBS: { name: string; img: string; text: string; joints: number[] }[] = [
  { name: 'Left Arm', img: 'ic_h2_arm_left', text: H2_ARM_TIP, joints: [15, 16, 17, 18, 19, 20, 21] },
  { name: 'Right Arm', img: 'ic_h2_arm_right', text: H2_ARM_TIP, joints: [22, 23, 24, 25, 26, 27, 28] },
  { name: 'Left Leg', img: 'ic_h2_leg_left', text: H2_LEG_TIP, joints: [0, 1, 2, 3, 4, 5] },
  { name: 'Right Leg', img: 'ic_h2_leg_right', text: H2_LEG_TIP, joints: [6, 7, 8, 9, 10, 11] },
  { name: 'Waist', img: 'ic_h2_waist', text: 'Insert the tool to lock the waist, then calibrate, as shown', joints: [12, 13, 14] },
  { name: 'Head_PITCH', img: 'ic_head_pitch', text: 'Face the robot. Center the head and push it to the limit, as shown', joints: [29] },
  { name: 'Head_YAW', img: 'ic_head_yaw', text: 'Face the robot. Rotate the head clockwise to the limit, as shown', joints: [30] },
];

const R1_ZERO_TORQUE = 'demarcate_zerotorque.sh';
const R1_RELEASE_SETTLE_MS = 5000;
const R1_TOPIC = {
  demarcate: 'rt/api/basic_demarcate/request',
  robotState: 'rt/api/robot_state/request',
};
/** Long-running robot-side steps (assisted move, motor / limb / IMU calibration). */
const R1_LONG_MS = 120000;

const R1_ASK =
  "Calibration configuration will affect the overall performance of the robot's movement. " +
  'Please do not calibrate arbitrarily.';
const R1_OFFSET_RESET = 'Calibration successful, offset configuration has been automatically reset for you.';

/** Gson-style float list (the app writes 0.0, not 0). */
const zeros = (n: number) => `[${Array(n).fill('0.0').join(',')}]`;

const GO2_POWER_CYCLE = (what: string) => `Power-cycle the robot for the ${what}calibration data to take effect.`;

const ASK =
  'Calibration affects the robot’s overall motion performance. ' +
  'Do not calibrate unless you know you need to.';

const PAYLOAD_NAME = 'sport_payload_json';
const PAYLOAD_TIP =
  'This configuration applies to the motion control when a Payload is added, ' +
  'if there is no Payload, please keep the initial configuration.';

/** One payload value: the app's LoadValueView limits and decimals. */
interface PayloadField {
  key: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  decimals: number;
}

const PAYLOAD_GROUPS: { title: string; fields: PayloadField[] }[] = [
  { title: 'Mass', fields: [{ key: 'mass', label: '', unit: 'kg', min: 0, max: 12, decimals: 2 }] },
  {
    title: 'Center of Mass',
    fields: ['x', 'y', 'z'].map((a) => ({ key: `com_${a}`, label: a, unit: 'm', min: -2, max: 2, decimals: 3 })),
  },
  {
    title: 'Inertia',
    fields: ['xx', 'yy', 'zz', 'xy', 'xz', 'yz'].map((a) => ({
      key: `i_${a}`, label: a, unit: 'kg·m²', min: -3, max: 3, decimals: 4,
    })),
  },
];

/** Parse a GET_CONFIG response into the field values. data is the response
 *  body (a JSON string or object) whose `content` holds the payload JSON. */
function parsePayload(data: unknown): Record<string, number> | null {
  try {
    const outer = typeof data === 'string' ? JSON.parse(data) : data;
    const c = outer && (outer as { content?: unknown }).content;
    const p = typeof c === 'string' ? JSON.parse(c) : c;
    if (!p || typeof p !== 'object') return null;
    const b = p as { mass?: number; com_to_body?: number[]; com_inertial_xx_yy_zz?: number[]; com_inertial_xy_xz_yz?: number[] };
    const v = (a: number[] | undefined, i: number) => Number(a?.[i] ?? 0);
    return {
      mass: Number(b.mass ?? 0),
      com_x: v(b.com_to_body, 0), com_y: v(b.com_to_body, 1), com_z: v(b.com_to_body, 2),
      i_xx: v(b.com_inertial_xx_yy_zz, 0), i_yy: v(b.com_inertial_xx_yy_zz, 1), i_zz: v(b.com_inertial_xx_yy_zz, 2),
      i_xy: v(b.com_inertial_xy_xz_yz, 0), i_xz: v(b.com_inertial_xy_xz_yz, 1), i_yz: v(b.com_inertial_xy_xz_yz, 2),
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Offset + Greet-Stability configuration (Go2).
 *
 * Both are faithful ports of the Go app v2.0.0 screens
 * `configSetting.OffsetActivity` and `configSetting.StabilityActivity`.
 * Each is a flat config_service entry read/written over rt/api/config
 * (GET_CONFIG 1002, SET_CONFIG 1001) exactly like Payload Configuration:
 *   - Offset   → name "sport_drift_json",   bean {run_vx,run_vy,run_vyaw,
 *                tau_z,walk_vx,walk_vy,walk_vyaw} (floats)
 *   - Stability→ name "greeting_gear_json",  bean {value} (integer gear)
 * Reset zeroes every field and saves straight away, as the app does.
 * ------------------------------------------------------------------ */

interface ConfigField {
  key: string;
  label: string;
  min: number;
  max: number;
  step: number;
  decimals: number;
  unit?: string;
}

interface ConfigFormSpec {
  title: string;
  icon: string;
  warn: string;
  name: string;                 // config_service entry name
  groups: { title: string; fields: ConfigField[] }[];
  order: string[];              // key order in the written content JSON
  intKeys?: string[];           // keys serialised as integers (no decimal point)
  savedMsg: string;
}

/** Gson-style number text: integers written as ints are plain, every other
 *  value keeps a decimal point (0 → "0.0"), matching the app's writes. */
export function cfgNumText(n: number, asInt: boolean): string {
  if (asInt) return String(Math.round(n));
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}

/** Pull a flat {key:number} map out of a GET_CONFIG response whose `content`
 *  holds the bean JSON. Missing keys read back as 0. */
export function parseFlatConfig(data: unknown, keys: string[]): Record<string, number> | null {
  try {
    const outer = typeof data === 'string' ? JSON.parse(data) : data;
    const c = outer && (outer as { content?: unknown }).content;
    const p = typeof c === 'string' ? JSON.parse(c) : c;
    if (!p || typeof p !== 'object') return null;
    const b = p as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const k of keys) out[k] = Number(b[k] ?? 0);
    return out;
  } catch {
    return null;
  }
}

export const OFFSET_SPEC: ConfigFormSpec = {
  title: 'Offset Configuration',
  icon: '/calib/offset_config.svg',
  warn:
    'This configuration modifies the offset direction in sport mode — please ' +
    'do not set it at random. It only takes effect in regular postures.',
  name: 'sport_drift_json',
  groups: [
    {
      title: 'Walk',
      fields: [
        { key: 'walk_vx', label: 'Vx', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
        { key: 'walk_vy', label: 'Vy', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
        { key: 'walk_vyaw', label: 'Vyaw', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
      ],
    },
    {
      title: 'Run',
      fields: [
        { key: 'run_vx', label: 'Vx', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
        { key: 'run_vy', label: 'Vy', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
        { key: 'run_vyaw', label: 'Vyaw', min: -0.5, max: 0.5, step: 0.02, decimals: 2 },
      ],
    },
    {
      title: 'Base Torque',
      fields: [{ key: 'tau_z', label: 'Tz', min: -15, max: 15, step: 1, decimals: 2 }],
    },
  ],
  order: ['run_vx', 'run_vy', 'run_vyaw', 'tau_z', 'walk_vx', 'walk_vy', 'walk_vyaw'],
  savedMsg: 'Saved.',
};

export const GREETING_SPEC: ConfigFormSpec = {
  title: 'Greet Stability Configuration',
  icon: '/calib/greet_stability.svg',
  warn:
    'Adjusts the motor power output for the greeting action. Different gears ' +
    'change how reliably the greeting succeeds — pick the one that suits your robot.',
  name: 'greeting_gear_json',
  groups: [
    {
      title: 'Gear',
      fields: [{ key: 'value', label: '', min: -5, max: 5, step: 1, decimals: 0 }],
    },
  ],
  order: ['value'],
  intKeys: ['value'],
  savedMsg: 'Saved.',
};

export class CalibrationPage {
  private container: HTMLElement;
  private content: HTMLElement;
  private cb: CalibrationCallbacks;
  /** Refresh timer of the live IMU readout (R1 IMU page). */
  private liveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(parent: HTMLElement, cb: CalibrationCallbacks) {
    this.cb = cb;

    this.container = document.createElement('div');
    this.container.className = 'calibration-page';

    const header = document.createElement('div');
    header.className = 'page-header';
    const backBtn = document.createElement('button');
    backBtn.className = 'page-back-btn';
    backBtn.innerHTML = `<img src="/sprites/nav-bar-left-icon.png" alt="Back" />`;
    backBtn.addEventListener('click', () => this.cb.onBack());
    header.appendChild(backBtn);
    const title = document.createElement('h2');
    title.textContent = 'Calibration';
    header.appendChild(title);
    this.container.appendChild(header);

    this.content = document.createElement('div');
    this.content.className = 'page-content calib-content';
    this.container.appendChild(this.content);

    parent.appendChild(this.container);

    this.renderMenu();
  }

  destroy(): void {
    this.stopLive();
    this.container.remove();
  }

  private stopLive(): void {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
  }

  private get isR1(): boolean {
    return this.cb.family === 'R1';
  }

  private get isG1(): boolean {
    return this.cb.family === 'G1';
  }

  private get isAs2(): boolean {
    return this.cb.family === 'As2';
  }

  private get isH2(): boolean {
    return this.cb.family === 'H2';
  }

  // ── Flow definitions ──────────────────────────────────────────────

  private legPanels(): Panel[] {
    const release: CmdStep = { run: () => this.cb.releaseMotion(), err: 'Failed to release the motors.' };
    const sh = (name: string, err: string): CmdStep => ({ run: () => this.cb.runScript(name), err });
    return [
      {
        label: 'Step 1',
        image: '/calib/leg_standard_1.png',
        tip: 'Place the robot as shown in the picture.',
        text: 'Place the robot horizontally; the motors output zero torque.',
        button: 'Calibrate',
        cmds: [release, sh('demarcate_all_joint_zerotorque.sh', 'Failed to put the joints into zero-torque mode.')],
      },
      {
        label: 'Step 2',
        image: '/calib/leg_standard_2.png',
        text: 'Keep the body motors centred in a triangular alignment — connect the touch points as the picture shows.',
        button: 'Calibrate',
        cmds: [sh('demarcate_all_joints_0.sh', 'Failed to calibrate the body motors.')],
      },
      {
        label: '',
        image: '/calib/leg_standard_3.png',
        text: 'Finish step two — the body rises upright.',
        button: 'Next',
        cmds: [], // local advance, no command (matches the app's hidden step)
      },
      {
        label: 'Step 3',
        image: '/calib/leg_standard_4.png',
        text: 'Use the calibration ruler to set the angle between the thigh and shin to a right angle.',
        button: 'Calibrate',
        cmds: [
          sh('demarcate_front_joints_12.sh', 'Failed to calibrate the front body motors.'),
          sh('demarcate_rear_joints_12.sh', 'Failed to calibrate the rear body motors.'),
        ],
      },
      {
        label: 'Step 4',
        image: '/calib/leg_standard_5.png',
        text: 'Keep the pose from step three and press Save.',
        button: 'Save',
        cmds: [sh('demarcate_save.sh', 'Failed to save the calibration data.')],
        terminal: true,
      },
    ];
  }

  private imuPanels(): Panel[] {
    const release: CmdStep = { run: () => this.cb.releaseMotion(), err: 'Failed to release the motors.' };
    const sh = (name: string, err: string): CmdStep => ({ run: () => this.cb.runScript(name), err });
    return [
      {
        label: '',
        image: '/calib/ic_imu_dog.png',
        text:
          'Place the robot on a smooth, even, completely level surface so that the four ' +
          'support pads on its abdomen fully touch the ground. Keep it still and free from vibration.',
        button: 'Start Calibration',
        confirm: 'Please check that the pose is correct.',
        cmds: [
          release,
          sh('demarcate_imu_zerotorque.sh', 'Failed to put the joints into zero-torque mode.'),
          sh('demarcate_imu.sh', 'Failed to calibrate the IMU.'),
        ],
        terminal: true,
      },
    ];
  }

  // ── R1 flows (Unitree Explorer 2.3.0) ─────────────────────────────

  /** R1 body variant from lowstate mode_machine; the app falls back to 26-DOF. */
  private r1Type(): number {
    const t = this.cb.machineType?.() ?? null;
    return t === 1 || t === 2 || t === 3 || t === 4 ? t : 1;
  }

  private r1TypeLabel(): string {
    const raw = this.cb.machineType?.() ?? null;
    const t = this.r1Type();
    const name = t === 2 ? '20-DOF' : t === 3 || t === 4 ? `R1A (type ${t})` : '26-DOF';
    return raw === null ? `Body type not reported yet; assuming ${name}.` : `Body type: ${name} (mode_machine ${raw}).`;
  }

  private async r1ScriptCode(line: string, timeoutMs?: number): Promise<ConfigResult> {
    if (this.cb.runScriptCode) return this.cb.runScriptCode(line, timeoutMs);
    return { code: (await this.cb.runScript(line)) ? 0 : -1 };
  }

  private async r1Request(topic: string, apiId: number, param: unknown, timeoutMs?: number): Promise<ConfigResult> {
    return this.cb.request ? this.cb.request(topic, apiId, param, timeoutMs) : { code: -1 };
  }

  private static failMsg(what: string, r: ConfigResult): string {
    return r.code === -1 ? `${what}: the robot did not answer.` : `${what} (code ${r.code}).`;
  }

  /** Release motion, then wait 5 s as the app does (sendCommand delayResultTime 5000) before zero torque:
   *  sent sooner, it lands while basic_service is reacting to the lowcmd stream stopping and fails with
   *  "Now State error -14". */
  private r1Release(): CmdStep {
    return {
      run: async () => {
        const ok = await this.cb.releaseMotion();
        if (ok) await new Promise((r) => setTimeout(r, R1_RELEASE_SETTLE_MS));
        return ok;
      },
      err: 'Failed to release the motors.',
    };
  }

  private r1ZeroTorque(): CmdStep {
    return {
      run: async () => {
        const r = await this.r1ScriptCode(R1_ZERO_TORQUE);
        return r.code === 0 || CalibrationPage.failMsg('Failed to enter the calibration waiting state', r);
      },
      err: '',
    };
  }

  /** robot_state 1001 {"name":"ai_sport","switch":1}: the app's openMotion(). */
  private async r1OpenMotion(): Promise<void> {
    await this.r1Request(R1_TOPIC.robotState, 1001, { name: 'ai_sport', switch: 1 });
  }

  private r1BodyFlow(): Flow {
    const t = this.r1Type();
    const key = t === 2 ? '20' : t === 3 ? 'a5' : t === 4 ? 'a7' : '26';
    const img = (n: number) => `/calib/r1/body_r1_${key}_${(t === 3 || t === 4) && n === 3 ? 2 : n}.webp`;
    const tips =
      t === 2 ? [
        'Before calibration, ensure the device is properly hung on the attached bracket. ' +
          'Click "Next" to enter the calibration waiting state.',
        'Place the thigh joint in the position shown in the picture to the limit position. Click on ' +
          '"Assisted Calibration". When assembling the dexterous hand, please use "Manual calibration".',
        'Please confirm that the joint is in the limit position as shown in the diagram (symmetrical limit ' +
          'positions for both legs and arms), and click "Calibrate" to complete.',
      ] : t === 3 || t === 4 ? [
        'Before calibration, please ensure that the equipment is securely fixed and there are no obstacles ' +
          'around. Click Next to enter the calibration-ready state.',
        'Click Auxiliary Calibration. When assembling the dexterous hand, please use Manual Calibration.',
        'Please confirm that the joints are positioned at the limit as shown in the image (waist and both arms ' +
          'should be symmetrically aligned at their limit positions), then click Calibrate to complete the process.',
      ] : [
        'Before calibration, ensure the device is properly hung on the attached bracket and insert the limit pin ' +
          'into the waist calibration hole. Click "Next" to enter the calibration waiting state.',
        'Rotate the waist joint counterclockwise to the limit position, and place the thigh joint in the position ' +
          'shown in the picture to the limit position. Click on "Assisted Calibration". When assembling the ' +
          'dexterous hand, please use "Manual calibration".',
        'Please confirm that the joint is in the limit position as shown in the diagram (symmetrical limit ' +
          'positions for both legs and arms), and click "Calibrate" to complete.',
      ];
    let code = -1;
    return {
      title: 'Body Calibration',
      successDesc: R1_OFFSET_RESET,
      panels: [
        {
          label: 'Step One', image: img(1), text: tips[0], button: 'Next step',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', image: img(2), text: tips[1], button: 'Assisted Calibration',
          confirm: 'The device will now auto-move to its calibration limit position; please stand clear.',
          secondary: { button: 'Manual Calibration', next: 2 },
          cmds: [{
            run: async () => {
              const r = await this.r1Request(R1_TOPIC.demarcate, 1001, { mode: 'auxiliarycali', data: '0' }, R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('Assisted calibration failed', r);
            },
            err: '',
          }],
        },
        {
          label: 'Step Three', image: img(3), text: tips[2], button: 'Calibrate',
          cmds: [{
            run: async () => {
              const r = await this.r1ScriptCode('basic_motorcali_motorcali.sh', R1_LONG_MS);
              code = r.code;
              return r.code === 0 || r.code === 255 || CalibrationPage.failMsg('Calibration failed', r);
            },
            err: '',
          }],
          terminal: true,
          // The app zeroes joint_offset_json on success, and restarts motion only on code 0.
          after: async () => {
            await this.cb.setConfig('joint_offset_json', `{"motor":${zeros(35)}}`);
            if (code === 0) await this.r1OpenMotion();
          },
        },
      ],
    };
  }

  /** Limbs the app lists for this body variant (indices into R1_LIMBS). */
  private r1LimbChoices(): number[] {
    const t = this.r1Type();
    return t === 2 ? [0, 1, 2, 3] : t === 3 || t === 4 ? [0, 1, 4, 5] : [0, 1, 2, 3, 4, 5];
  }

  private r1LimbFlow(li: number): Flow {
    const t = this.r1Type();
    const limb = R1_LIMBS[li];
    const sfx = t === 3 ? '_a5' : t === 4 ? '_a7' : '';
    const limbImg = (() => {
      switch (li) {
        case 0: return `ic_r1_arm_left${sfx || (t === 2 ? '' : '_26')}`;
        case 1: return `ic_r1_arm_right${sfx || (t === 2 ? '' : '_26')}`;
        case 2: return t === 2 ? 'ic_r1_leg_left' : 'ic_r1_leg_left_26';
        case 3: return t === 2 ? 'ic_r1_leg_right' : 'ic_r1_leg_right_26';
        case 4: return `ic_r1_waist${sfx}`;
        default: return `ic_r1_head${sfx}`;
      }
    })();
    const firstImg = t === 3 ? 'body_r1_a5_1' : t === 4 ? 'body_r1_a7_1' : 'ic_limb_body_r1';
    const waist = li === 4;
    const mask = limb.joints.reduce((m, j) => m + 2 ** j, 0);
    let code = -1;
    return {
      title: `Limb Calibration · ${limb.name}`,
      successDesc: '',
      panels: [
        {
          label: 'Step One', tip: 'Place robot as the picture shows', image: `/calib/r1/${firstImg}.webp`,
          text: waist
            ? 'Before calibration, ensure the device is properly hung on the attached bracket and insert the limit ' +
              'pin into the waist calibration hole. Click "Initialize" to enter the calibration waiting state.'
            : t === 3 || t === 4
              ? 'Before calibration, please ensure that the equipment is securely fixed and there are no obstacles ' +
                'around. Click Initialize to enter the calibration-ready state.'
              : 'Please ensure that the device is properly suspended on the attached bracket before calibration. ' +
                'Click "Initialize" to enter the calibration waiting state.',
          button: 'Initialization',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', tip: 'Place robot as the picture shows', image: `/calib/r1/${limbImg}.webp`,
          text: waist
            ? 'Facing the robot, rotate the waist joint counterclockwise to the limit position as shown in the ' +
              'highlighted part of the figure.'
            : 'Facing the robot, place the highlighted parts to the limit positions of each motor as shown in the diagram.',
          button: 'Calibrate',
          cmds: [{
            run: async () => {
              const r = await this.r1ScriptCode(`basic_motorcali_partmotorcali.sh ${mask}`, R1_LONG_MS);
              code = r.code;
              return r.code === 0 || r.code === 255 || CalibrationPage.failMsg('Calibration failed', r);
            },
            err: '',
          }],
          terminal: true,
          after: async () => { if (code === 0) await this.r1OpenMotion(); },
        },
      ],
    };
  }

  private r1ImuFlow(): Flow {
    return {
      title: 'IMU Calibration',
      successDesc: '',
      panels: [{
        label: '',
        image: '/calib/r1/ic_imu_r1.webp',
        text:
          'Place robot in a vertical suspension or seated position on a horizontal surface, ensuring that the ' +
          'upper body is precisely horizontal (you can use a spirit level placed on the shoulders) and keep it ' +
          'still, avoiding any vibrations.',
        button: 'Initialization',
        confirm: 'Please check if the pose is right.',
        liveImu: true,
        cmds: [
          this.r1Release(),
          this.r1ZeroTorque(),
          {
            run: async () => {
              const r = await this.r1ScriptCode('demarcate_imucalibration.sh', R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('IMU calibration failed', r);
            },
            err: '',
          },
        ],
        terminal: true,
        // The app's resetOffset(): zero both IMU offset configs, then restart motion. The app sends two
        // values here, which R1 1.4.2's basic_service rejects ("offset JSON parse error: size error!,
        // json:2,target:3"); three zeros, as the app's own IMU Offset page sends, are accepted.
        after: async () => {
          await this.cb.setConfig('secondaryimu_offset_json', `{"secondaryimu":${zeros(3)}}`);
          await this.cb.setConfig('imu_offset_json', `{"imu":${zeros(3)}}`);
          await this.r1OpenMotion();
        },
      }],
    };
  }


  // ── G1 flows (Unitree Explorer 2.3.0, com.unitree.g1.ui.standard, firmware >= 1.4.6) ──

  /** 23-DOF unless lowstate mode_machine says otherwise (4 = 23-DOF, 5 / 6 = 29-DOF); the app defaults to 23. */
  private g1Is23(): boolean {
    const t = this.cb.machineType?.() ?? null;
    return t === null || t === 0 || t === 1 || t === 4;
  }

  private g1TypeLabel(): string {
    const raw = this.cb.machineType?.() ?? null;
    const name = this.g1Is23() ? '23-DOF' : '29-DOF';
    return raw === null ? `Body type not reported yet; assuming ${name}.` : `Body type: ${name} (mode_machine ${raw}).`;
  }

  /** The app's resetJointOffset() for G1: config joint_offset_json with 35 zeros. */
  private async g1ResetJointOffset(): Promise<void> {
    await this.cb.setConfig('joint_offset_json', `{"motor":${zeros(35)}}`);
  }

  private g1BodyFlow(): Flow {
    const img = (n: number) => `/calib/g1/body_g1_${n}.webp`;
    const calibrate = (): CmdStep => ({
      run: async () => {
        const r = await this.r1ScriptCode('basic_motorcali_motorcali.sh', R1_LONG_MS);
        return r.code === 0 || CalibrationPage.failMsg('Calibration failed', r);
      },
      err: '',
    });
    const after = async () => { await this.g1ResetJointOffset(); await this.r1OpenMotion(); };
    return {
      title: 'Full-Body Calibration',
      successDesc: R1_OFFSET_RESET,
      panels: [
        {
          label: 'Step One', image: img(1), button: 'Next step',
          text: 'Before calibration, ensure the device is properly suspended. Click Next to proceed to the ready ' +
            'state for calibration.',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', image: img(2), button: 'Assisted Calibration',
          text: 'For 29-DoF: secure waist block. Click Auto-Move to Calibrate. The device will automatically rotate ' +
            'to the calibration position. For dexterous hand devices, use manual calibration to prevent damage.',
          confirm: 'The device will now auto-move to its calibration limit position; please stand clear.',
          secondary: { button: 'Manual Calibration', next: 3 },
          cmds: [{
            run: async () => {
              const r = await this.r1Request(R1_TOPIC.demarcate, 1001, { mode: 'auxiliarycali', data: '0' }, R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('Assisted calibration failed', r);
            },
            err: '',
          }],
        },
        {
          label: 'Step Three', image: img(3), button: 'Calibrate',
          text: 'Manually roll thighs to the calibration pose. Confirm all joints match the diagram and click ' +
            'Calibrate to finish.',
          cmds: [calibrate()], terminal: true, after,
        },
        {
          label: 'Step Three', image: img(3), button: 'Calibrate',
          text: 'Face the robot and rotate the waist joint counterclockwise to its limit, while all other joints are ' +
            'engaged to their limits with the legs and arms reaching symmetrical limits. Click Calibrate to finish.',
          cmds: [calibrate()], terminal: true, after,
        },
      ],
    };
  }

  private g1LimbFlow(li: number): Flow {
    const is23 = this.g1Is23();
    const limb = G1_LIMBS[li];
    const joints = is23 ? limb.j23 : limb.j29;
    const mask = joints.reduce((m, j) => m + 2 ** j, 0);
    const text = li <= 1
      ? 'Position the robotic arm to the mechanical limit according to the highlighted section in the figure, ' +
        'oriented toward the robot.'
      : li <= 3
        ? 'Position the leg joints to their mechanical limits as indicated in the highlighted section of the figure, ' +
          'oriented toward the machine.'
        : is23
          ? 'Rotate the waist Z-axis motor counterclockwise to the mechanical limit, oriented toward the machine, ' +
            'as shown in the highlighted section of the figure.'
          : 'Securely lock the waist fixation component, then rotate the waist Z-axis motor counterclockwise to the ' +
            'mechanical limit, oriented toward the machine, as shown in the highlighted section of the figure.';
    return {
      title: `Limb-Specific Calibration · ${limb.name}`,
      successDesc: R1_OFFSET_RESET,
      panels: [
        {
          label: 'Step One', tip: 'Place robot as the picture shows', image: '/calib/g1/ic_limb_body.webp',
          text: 'Make sure the device is suspended properly and click Initialize to enter zero torque.',
          button: 'Initialization',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', tip: 'Place robot as the picture shows',
          image: `/calib/g1/ic_${is23 ? 23 : 29}_${limb.img}.webp`,
          text, button: 'Calibrate',
          cmds: [{
            run: async () => {
              const r = await this.r1ScriptCode(`basic_motorcali_partmotorcali.sh ${mask}`, R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('Calibration failed', r);
            },
            err: '',
          }],
          terminal: true,
          after: async () => { await this.g1ResetJointOffset(); await this.r1OpenMotion(); },
        },
      ],
    };
  }

  private g1ImuFlow(): Flow {
    const flow = this.r1ImuFlow();
    flow.panels[0].image = '/calib/g1/ic_imu_g1.webp';
    return flow;
  }

  // ── H2 flows (Unitree Explorer 2.3.0, com.unitree.h2.ui.standard) ──
  // Same robot-side scripts and success handling as R1 (H2BodyAutoViewModel / H2LimbViewModel / H2ImuModel).

  private h2BodyFlow(): Flow {
    const img = (n: number) => `/calib/h2/body_h2_${n}.webp`;
    let code = -1;
    const calibrate: CmdStep = {
      run: async () => {
        const r = await this.r1ScriptCode('basic_motorcali_motorcali.sh', R1_LONG_MS);
        code = r.code;
        return r.code === 0 || r.code === 255 || CalibrationPage.failMsg('Calibration failed', r);
      },
      err: '',
    };
    const step3: Panel = {
      label: 'Step Three', image: img(3), button: 'Calibration',
      text: 'Please restore the machine to vertical suspension, arm vertical inward, foot up to the limit and then ' +
        'start to complete the calibration',
      cmds: [calibrate],
      terminal: true,
      // The app zeroes joint_offset_json on 0 and 255, and restarts motion only on 0.
      after: async () => {
        await this.g1ResetJointOffset();
        if (code === 0) await this.r1OpenMotion();
      },
    };
    return {
      title: 'Body Calibration',
      successDesc: R1_OFFSET_RESET,
      panels: [
        {
          label: 'Step One', image: img(1), button: 'Next step',
          text: 'Make sure the machine is suspended vertically and the motor enters zero torque',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', image: img(2), button: 'Assisted Calibration',
          text: 'Facing the machine, the waist motor turns counterclockwise to the limit, and the other joints are ' +
            'stuck to the limit as shown in the figure (the limit positions of both legs and arms are symmetrical).',
          confirm: 'The device will now auto-move to its calibration limit position; please stand clear.',
          secondary: { button: 'Manual Calibration', next: 2 },
          cmds: [{
            run: async () => {
              const r = await this.r1Request(R1_TOPIC.demarcate, 1001, { mode: 'auxiliarycali', data: '0' }, R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('Assisted calibration failed', r);
            },
            err: '',
          }],
        },
        step3,
      ],
    };
  }

  private h2LimbFlow(li: number): Flow {
    const limb = H2_LIMBS[li];
    const mask = limb.joints.reduce((m, j) => m + 2 ** j, 0);
    let code = -1;
    return {
      title: `Limb Calibration · ${limb.name}`,
      successDesc: R1_OFFSET_RESET,
      panels: [
        {
          label: 'Step One', tip: 'Place robot as the picture shows', image: '/calib/h2/ic_limb_body_h2.webp',
          text: 'Make sure the device is suspended properly and click Initialize to enter zero torque',
          button: 'Initialization',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', tip: 'Place robot as the picture shows', image: `/calib/h2/${limb.img}.webp`,
          text: limb.text,
          button: 'Calibration',
          cmds: [{
            run: async () => {
              const r = await this.r1ScriptCode(`basic_motorcali_partmotorcali.sh ${mask}`, R1_LONG_MS);
              code = r.code;
              return r.code === 0 || r.code === 255 || CalibrationPage.failMsg('Calibration failed', r);
            },
            err: '',
          }],
          terminal: true,
          after: async () => { if (code === 0) await this.r1OpenMotion(); },
        },
      ],
    };
  }

  private h2ImuFlow(): Flow {
    const flow = this.r1ImuFlow();
    flow.panels[0].image = '/calib/h2/ic_imu_h2.webp';
    return flow;
  }

  // ── As2 flows (Unitree Explorer 2.3.0, com.unitree.a2.ui.standard: A2LegActivity / A2ImuActivity) ──
  // Same robot-side scripts as G1. Unlike G1 / R1 the app doesn't restart motion afterwards: it asks for a
  // restart of the robot.

  private as2LegFlow(): Flow {
    const tip = 'Place robot as the picture shows';
    const pose = '/calib/as2/leg_standard_a2_1.webp';
    const text = 'Place the robot dog on level ground. Swing the joints to the limit, as shown in the image.';
    const calibrate = (): CmdStep => ({
      run: async () => {
        const r = await this.r1ScriptCode('basic_motorcali_motorcali.sh', R1_LONG_MS);
        return r.code === 0 || CalibrationPage.failMsg('Calibration failed', r);
      },
      err: '',
    });
    // resetJointOffset(): As2 isn't on the app's basic-API list, so it's joint_offset_json with 35 zeros.
    const after = async () => { await this.g1ResetJointOffset(); };
    return {
      title: 'Motor Calibration',
      successDesc: 'Calibration successful, offset configuration has been automatically reset for you. ' +
        'Restart the robot.',
      panels: [
        {
          label: 'Step One', tip, image: '/calib/as2/ic_imu_a2.webp',
          text: 'Motor will enter zero torque. Please ensure robot is lying down horizontally.',
          button: 'Initialization',
          cmds: [this.r1Release(), this.r1ZeroTorque()],
        },
        {
          label: 'Step Two', tip, image: pose, text, button: 'Calibration',
          cmds: [calibrate()], terminal: true, after,
          secondary: {
            button: 'Assisted Calibration', next: 2,
            confirm: 'The device will now auto-move to its calibration limit position; please stand clear.',
            cmds: [{
              run: async () => {
                const r = await this.r1Request(R1_TOPIC.demarcate, 1001, { mode: 'auxiliarycali', data: '0' }, R1_LONG_MS);
                return r.code === 0 || CalibrationPage.failMsg('Assisted calibration failed', r);
              },
              err: '',
            }],
          },
        },
        {
          label: 'Step Three', tip, image: pose, text, button: 'Confirm',
          cmds: [calibrate()], terminal: true, after,
        },
      ],
    };
  }

  private as2ImuFlow(): Flow {
    return {
      title: 'IMU Calibration',
      successDesc: 'Please restart the robot to apply the calibrated data.',
      panels: [{
        label: '',
        image: '/calib/as2/ic_imu_a2.webp',
        text:
          'Place the robot on a smooth and even surface, ensuring that the four support pads on the robot\'s ' +
          'abdomen fully adhere to the ground (the ground needs to be completely level). Keep it stationary and ' +
          'free from vibration.',
        button: 'Initialization',
        confirm: 'Please check if the pose is right.',
        liveImu: 'body',
        cmds: [
          this.r1Release(),
          this.r1ZeroTorque(),
          {
            run: async () => {
              const r = await this.r1ScriptCode('demarcate_imucalibration.sh', R1_LONG_MS);
              return r.code === 0 || CalibrationPage.failMsg('IMU calibration failed', r);
            },
            err: '',
          },
        ],
        terminal: true,
        // The app's resetOffset(): zero both IMU offset configs (3 values each); no motion restart.
        after: async () => {
          await this.cb.setConfig('secondaryimu_offset_json', `{"secondaryimu":${zeros(3)}}`);
          await this.cb.setConfig('imu_offset_json', `{"imu":${zeros(3)}}`);
        },
      }],
    };
  }

  // ── Screens ───────────────────────────────────────────────────────

  private renderMenu(): void {
    this.stopLive();
    this.content.innerHTML = '';

    const warn = document.createElement('div');
    warn.className = 'calib-warn';
    warn.textContent = this.isR1 || this.isG1 || this.isAs2 || this.isH2 ? R1_ASK : ASK;
    this.content.appendChild(warn);

    const grid = document.createElement('div');
    grid.className = 'calib-menu';

    if (this.isH2) {
      grid.appendChild(this.menuCard(
        'Limb Calibration',
        'Recalibrate one arm, one leg, the waist or a head joint.',
        '/calib/h2/ic_limb_body_h2.webp',
        () => { if (this.cb.isConnected()) this.renderLimbPicker(); },
      ));
      grid.appendChild(this.menuCard(
        'IMU Calibration',
        'Zero the Body and Crotch IMUs with the upper body level.',
        '/calib/h2/ic_imu_h2.webp',
        () => this.startFlow(this.h2ImuFlow()),
      ));
      grid.appendChild(this.menuCard(
        'Body Calibration',
        'Zero every joint at its limit position. Unitree shows this only in its factory app.',
        '/calib/h2/body_h2_1.webp',
        () => this.startFlow(this.h2BodyFlow()),
      ));
    } else if (this.isAs2) {
      grid.appendChild(this.menuCard(
        'Motor Calibration',
        'Zero every leg joint at its limit position, by hand or with an assisted move.',
        '/calib/as2/leg_standard_a2_1.webp',
        () => this.startFlow(this.as2LegFlow()),
      ));
      grid.appendChild(this.menuCard(
        'IMU Calibration',
        'Zero the body IMU with the robot lying level on its four belly pads.',
        '/calib/as2/ic_imu_a2.webp',
        () => this.startFlow(this.as2ImuFlow()),
      ));
    } else if (this.isG1) {
      const info = document.createElement('div');
      info.className = 'calib-type';
      info.textContent = this.g1TypeLabel();
      this.content.appendChild(info);
      grid.appendChild(this.menuCard(
        'Full-Body Calibration',
        'Zero every joint at its limit position, with an assisted move or by hand.',
        '/calib/g1/body_g1_1.webp',
        () => this.startFlow(this.g1BodyFlow()),
      ));
      grid.appendChild(this.menuCard(
        'Limb-Specific Calibration',
        'Recalibrate one arm, one leg or the waist.',
        '/calib/g1/ic_limb_body.webp',
        () => { if (this.cb.isConnected()) this.renderLimbPicker(); },
      ));
      grid.appendChild(this.menuCard(
        'IMU Calibration',
        'Zero the Body and Crotch IMUs with the upper body level.',
        '/calib/g1/ic_imu_g1.webp',
        () => this.startFlow(this.g1ImuFlow()),
      ));
    } else if (this.isR1) {
      const t = this.r1Type();
      const key = t === 2 ? '20' : t === 3 ? 'a5' : t === 4 ? 'a7' : '26';
      const info = document.createElement('div');
      info.className = 'calib-type';
      info.textContent = this.r1TypeLabel();
      this.content.appendChild(info);
      grid.appendChild(this.menuCard(
        'Body Calibration',
        'Zero every joint at its limit position, with an assisted move or by hand.',
        `/calib/r1/body_r1_${key}_1.webp`,
        () => this.startFlow(this.r1BodyFlow()),
      ));
      grid.appendChild(this.menuCard(
        'Limb Calibration',
        'Recalibrate one arm, leg, the waist or the head.',
        `/calib/r1/${t === 3 ? 'body_r1_a5_1' : t === 4 ? 'body_r1_a7_1' : 'ic_limb_body_r1'}.webp`,
        () => { if (this.cb.isConnected()) this.renderLimbPicker(); },
      ));
      // The app hides the IMU section on R1A bodies (mode_machine 3 / 4).
      if (t !== 3 && t !== 4) {
        grid.appendChild(this.menuCard(
          'IMU Calibration',
          'Zero the Body and Crotch IMUs with the upper body level.',
          '/calib/r1/ic_imu_r1.webp',
          () => this.startFlow(this.r1ImuFlow()),
        ));
      }
    } else {
      grid.appendChild(this.menuCard(
        'Body Calibration',
        'Zero the leg joints. Needs the physical calibration ruler.',
        '/calib/leg_standard_1.png',
        () => this.startFlow({ title: 'Body Calibration', panels: this.legPanels(), successDesc: GO2_POWER_CYCLE('') }),
      ));
      grid.appendChild(this.menuCard(
        'IMU Calibration',
        'Correct the IMU mounting offset so the robot reads level.',
        '/calib/ic_imu_dog.png',
        () => this.startFlow({ title: 'IMU Calibration', panels: this.imuPanels(), successDesc: GO2_POWER_CYCLE('IMU ') }),
      ));
      grid.appendChild(this.menuCard(
        'Payload Configuration',
        'Mass, centre of mass and inertia of an added payload, for motion control.',
        '/calib/ic_load_dog.png',
        () => { if (this.cb.isConnected()) void this.renderPayload(); },
      ));
      grid.appendChild(this.menuCard(
        'Offset Configuration',
        'Trim residual drift in walk and run motion, and the base turning torque.',
        OFFSET_SPEC.icon,
        () => { if (this.cb.isConnected()) void this.renderConfigForm(OFFSET_SPEC); },
      ));
      grid.appendChild(this.menuCard(
        'Greet Stability Configuration',
        'Set the motor power gear for the greeting action.',
        GREETING_SPEC.icon,
        () => { if (this.cb.isConnected()) void this.renderConfigForm(GREETING_SPEC); },
      ));
    }

    this.content.appendChild(grid);
  }

  private menuCard(title: string, desc: string, image: string, onClick: () => void): HTMLElement {
    const card = document.createElement('button');
    card.className = 'calib-card';
    const img = document.createElement('img');
    img.src = image;
    img.alt = '';
    card.appendChild(img);
    const body = document.createElement('div');
    body.className = 'calib-card-body';
    const t = document.createElement('div');
    t.className = 'calib-card-title';
    t.textContent = title;
    const d = document.createElement('div');
    d.className = 'calib-card-desc';
    d.textContent = desc;
    body.appendChild(t);
    body.appendChild(d);
    card.appendChild(body);
    card.addEventListener('click', onClick);
    return card;
  }

  /** Flow bar: back to the menu, the flow title and an optional step chip. */
  private flowBar(title: string, chip?: string): { bar: HTMLElement; back: HTMLButtonElement } {
    const bar = document.createElement('div');
    bar.className = 'calib-flow-bar';
    const back = document.createElement('button');
    back.className = 'calib-flow-back';
    back.textContent = '‹ Calibration';
    back.addEventListener('click', () => this.renderMenu());
    bar.appendChild(back);
    const ft = document.createElement('span');
    ft.className = 'calib-flow-title';
    ft.textContent = title;
    bar.appendChild(ft);
    if (chip) {
      const c = document.createElement('span');
      c.className = 'calib-step-chip';
      c.textContent = chip;
      bar.appendChild(c);
    }
    return { bar, back };
  }

  /** R1 Limb Calibration: pick the limb first, as the app's list popup does. */
  private renderLimbPicker(): void {
    this.stopLive();
    this.content.innerHTML = '';
    this.content.appendChild(this.flowBar(this.isG1 ? 'Limb-Specific Calibration' : 'Limb Calibration').bar);
    const card = document.createElement('div');
    card.className = 'calib-panel';
    const text = document.createElement('div');
    text.className = 'calib-text';
    text.textContent = 'Choose the part to calibrate.';
    card.appendChild(text);
    const list = document.createElement('div');
    list.className = 'calib-limb-list';
    const choices = this.isH2
      ? H2_LIMBS.map((l, li) => ({ name: l.name, flow: () => this.h2LimbFlow(li) }))
      : this.isG1
      ? G1_LIMBS.map((l, li) => ({ name: l.name, flow: () => this.g1LimbFlow(li) }))
      : this.r1LimbChoices().map((li) => ({ name: R1_LIMBS[li].name, flow: () => this.r1LimbFlow(li) }));
    for (const c of choices) {
      const b = document.createElement('button');
      b.className = 'calib-limb-btn';
      b.textContent = c.name;
      b.addEventListener('click', () => this.startFlow(c.flow()));
      list.appendChild(b);
    }
    card.appendChild(list);
    this.content.appendChild(card);
  }

  private startFlow(flow: Flow): void {
    if (!this.cb.isConnected()) {
      this.renderMenu();
      return;
    }
    this.renderPanel(flow, 0);
  }

  private renderPanel(flow: Flow, index: number): void {
    const panel = flow.panels[index];
    this.stopLive();
    this.content.innerHTML = '';

    const { bar, back } = this.flowBar(flow.title, panel.label || undefined);
    this.content.appendChild(bar);

    const card = document.createElement('div');
    card.className = 'calib-panel';

    if (panel.tip) {
      const tip = document.createElement('div');
      tip.className = 'calib-tip';
      tip.textContent = panel.tip;
      card.appendChild(tip);
    }

    const img = document.createElement('img');
    img.className = 'calib-img';
    img.src = panel.image;
    img.alt = '';
    card.appendChild(img);

    if (panel.liveImu) card.appendChild(this.liveImuBox(panel.liveImu === 'body'));

    const text = document.createElement('div');
    text.className = 'calib-text';
    text.textContent = panel.text;
    card.appendChild(text);

    const status = document.createElement('div');
    status.className = 'calib-status';
    card.appendChild(status);

    const btn = document.createElement('button');
    btn.className = 'calib-action-btn';
    btn.textContent = panel.button;
    card.appendChild(btn);

    // Pose / safety check (the app's confirm dialog), shown in the page instead of a
    // browser dialog: the first press shows the question, the second runs.
    let confirmed = !panel.confirm;
    let sConfirmed = !panel.secondary?.confirm;
    const cancel = document.createElement('button');
    cancel.className = 'calib-cancel-btn';
    cancel.textContent = 'Cancel';
    cancel.style.display = 'none';

    let secondary: HTMLButtonElement | null = null;
    if (panel.secondary) {
      const s = panel.secondary;
      const sb = document.createElement('button');
      secondary = sb;
      sb.className = 'calib-secondary-btn';
      sb.textContent = s.button;
      sb.addEventListener('click', async () => {
        if (!s.cmds?.length) {
          this.renderPanel(flow, s.next);
          return;
        }
        if (!sConfirmed) {
          sConfirmed = true;
          status.className = 'calib-status confirm';
          status.textContent = s.confirm!;
          sb.textContent = 'Confirm';
          cancel.style.display = '';
          return;
        }
        cancel.style.display = 'none';
        btn.disabled = true;
        back.disabled = true;
        sb.disabled = true;
        status.className = 'calib-status running';
        status.textContent = 'Working…';
        const errMsg = await this.runSequence(s.cmds);
        if (errMsg) {
          btn.disabled = false;
          back.disabled = false;
          sb.disabled = false;
          status.className = 'calib-status error';
          status.textContent = errMsg;
          sb.textContent = 'Retry';
          return;
        }
        this.renderPanel(flow, s.next);
      });
      card.appendChild(sb);
    }

    card.appendChild(cancel);
    cancel.addEventListener('click', () => {
      confirmed = !panel.confirm;
      sConfirmed = !panel.secondary?.confirm;
      cancel.style.display = 'none';
      status.className = 'calib-status';
      status.textContent = '';
      btn.textContent = panel.button;
      if (secondary && panel.secondary) secondary.textContent = panel.secondary.button;
    });

    btn.addEventListener('click', async () => {
      if (!confirmed) {
        confirmed = true;
        status.className = 'calib-status confirm';
        status.textContent = panel.confirm!;
        btn.textContent = 'Confirm';
        cancel.style.display = '';
        return;
      }
      cancel.style.display = 'none';

      // Local-only advance (no command).
      if (panel.cmds.length === 0) {
        this.renderPanel(flow, index + 1);
        return;
      }

      btn.disabled = true;
      back.disabled = true;
      if (secondary) secondary.disabled = true;
      status.className = 'calib-status running';
      status.textContent = 'Working…';

      const errMsg = await this.runSequence(panel.cmds);

      if (errMsg) {
        btn.disabled = false;
        back.disabled = false;
        if (secondary) secondary.disabled = false;
        status.className = 'calib-status error';
        status.textContent = errMsg;
        btn.textContent = 'Retry';
        return;
      }

      if (panel.terminal) {
        if (panel.after) {
          status.textContent = 'Finishing…';
          try { await panel.after(); } catch { /* the app ignores these results too */ }
        }
        this.renderSuccess(flow);
      } else {
        this.renderPanel(flow, index + 1);
      }
    });

    this.content.appendChild(card);
  }

  /** Live Body / Crotch IMU roll-pitch-yaw, refreshed twice a second (R1 IMU page). */
  private liveImuBox(bodyOnly = false): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'calib-imu-live';
    const make = (title: string) => {
      const box = document.createElement('div');
      box.className = 'calib-imu-box';
      const t = document.createElement('div');
      t.className = 'calib-imu-title';
      t.textContent = title;
      const v = document.createElement('div');
      v.className = 'calib-imu-values';
      box.appendChild(t);
      box.appendChild(v);
      wrap.appendChild(box);
      return v;
    };
    const bodyV = make('Body IMU');
    const crotchV = bodyOnly ? null : make('Crotch IMU');
    const fmt = (r: ImuReading | null) => {
      if (!r || r.rpy.length < 3) return 'No data';
      const d = (x: number) => `${((x * 180) / Math.PI).toFixed(2)}°`;
      const temp = typeof r.temp === 'number' ? `  ${r.temp}℃` : '';
      return `Roll ${d(r.rpy[0])}  Pitch ${d(r.rpy[1])}  Yaw ${d(r.rpy[2])}${temp}`;
    };
    const tick = () => {
      const s = this.cb.imu?.() ?? { body: null, crotch: null };
      bodyV.textContent = fmt(s.body);
      if (crotchV) crotchV.textContent = fmt(s.crotch);
    };
    tick();
    this.liveTimer = setInterval(tick, 500);
    return wrap;
  }

  /** Run commands in order; return the first failure's message, or null if all passed. */
  private async runSequence(cmds: CmdStep[]): Promise<string | null> {
    for (const c of cmds) {
      let res: boolean | string = false;
      try {
        res = await c.run();
      } catch {
        res = false;
      }
      if (res === true) continue;
      return typeof res === 'string' ? res : c.err;
    }
    return null;
  }

  // ── Payload Configuration ─────────────────────────────────────────

  /** Generic flat config_service form (Offset / Greet Stability), mirroring
   *  the app's OffsetActivity / StabilityActivity: load on open, validate and
   *  save, and re-read what the robot stored. Reset zeroes and saves. */
  private async renderConfigForm(spec: ConfigFormSpec): Promise<void> {
    this.content.innerHTML = '';
    const { bar, back } = this.flowBar(spec.title);
    this.content.appendChild(bar);

    const warn = document.createElement('div');
    warn.className = 'calib-warn';
    warn.textContent = spec.warn;
    this.content.appendChild(warn);

    const card = document.createElement('div');
    card.className = 'calib-panel payload-panel calib-cfg';

    const inputs = new Map<string, { field: ConfigField; input: HTMLInputElement }>();
    for (const g of spec.groups) {
      const group = document.createElement('div');
      group.className = 'payload-group';
      const gt = document.createElement('div');
      gt.className = 'payload-group-title';
      gt.textContent = g.title;
      group.appendChild(gt);
      const rows = document.createElement('div');
      rows.className = 'payload-fields';
      for (const f of g.fields) {
        const row = document.createElement('label');
        row.className = 'payload-field';
        if (f.label) {
          const l = document.createElement('span');
          l.className = 'payload-field-label';
          l.textContent = f.label;
          row.appendChild(l);
        }
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'payload-input';
        input.min = String(f.min);
        input.max = String(f.max);
        input.step = String(f.step);
        input.value = (0).toFixed(f.decimals);
        input.title = `${f.min} ~ ${f.max}`;
        input.addEventListener('input', () => input.classList.remove('invalid'));
        row.appendChild(input);
        if (f.unit) {
          const u = document.createElement('span');
          u.className = 'payload-field-unit';
          u.textContent = f.unit;
          row.appendChild(u);
        }
        rows.appendChild(row);
        inputs.set(f.key, { field: f, input });
      }
      group.appendChild(rows);
      card.appendChild(group);
    }

    const status = document.createElement('div');
    status.className = 'calib-status';
    card.appendChild(status);

    const btns = document.createElement('div');
    btns.className = 'payload-btns';
    const resetBtn = document.createElement('button');
    resetBtn.className = 'calib-action-btn';
    resetBtn.textContent = 'Reset';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'calib-action-btn';
    saveBtn.textContent = 'Save';
    btns.appendChild(resetBtn);
    btns.appendChild(saveBtn);
    card.appendChild(btns);
    this.content.appendChild(card);

    const setBusy = (busy: boolean) => {
      resetBtn.disabled = busy;
      saveBtn.disabled = busy;
      back.disabled = busy;
    };
    const show = (vals: Record<string, number>) => {
      for (const { field, input } of inputs.values()) {
        input.value = (vals[field.key] ?? 0).toFixed(field.decimals);
        input.classList.remove('invalid');
      }
    };

    const load = async (): Promise<boolean> => {
      const r = await this.cb.getConfig(spec.name);
      if (r.code === 8202) {            // nothing stored yet: initial configuration
        show({});
        return true;
      }
      const vals = r.code === 0 ? parseFlatConfig(r.data, spec.order) : null;
      if (!vals) {
        status.className = 'calib-status error';
        status.textContent = r.code === -1
          ? 'The robot did not answer.'
          : `Could not read the configuration (code ${r.code}).`;
        return false;
      }
      show(vals);
      return true;
    };

    const save = async () => {
      const vals: Record<string, number> = {};
      for (const { field, input } of inputs.values()) {
        const v = Number(input.value);
        if (input.value.trim() === '' || !Number.isFinite(v) || v < field.min || v > field.max) {
          input.classList.add('invalid');
          input.focus();
          status.className = 'calib-status error';
          status.textContent = `Enter a value from ${field.min} to ${field.max}.`;
          return;
        }
        vals[field.key] = Number(v.toFixed(field.decimals));
      }
      const content =
        '{' +
        spec.order
          .map((k) => `"${k}":${cfgNumText(vals[k] ?? 0, spec.intKeys?.includes(k) ?? false)}`)
          .join(',') +
        '}';
      setBusy(true);
      status.className = 'calib-status running';
      status.textContent = 'Saving…';
      const r = await this.cb.setConfig(spec.name, content);
      if (r.code !== 0) {
        setBusy(false);
        status.className = 'calib-status error';
        status.textContent = r.code === -1 ? 'Execution Failed (no answer).' : `Execution Failed (code ${r.code}).`;
        return;
      }
      const ok = await load();          // re-read what the robot stored, as the app does
      setBusy(false);
      if (ok) {
        status.className = 'calib-status confirm';
        status.textContent = spec.savedMsg;
      }
    };

    // App parity: Reset zeroes every field and saves straight away.
    resetBtn.addEventListener('click', () => {
      show({});
      void save();
    });
    saveBtn.addEventListener('click', () => void save());

    setBusy(true);
    status.className = 'calib-status running';
    status.textContent = 'Loading…';
    if (await load()) {
      status.className = 'calib-status';
      status.textContent = '';
    }
    setBusy(false);
  }

  private async renderPayload(): Promise<void> {
    this.content.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'calib-flow-bar';
    const back = document.createElement('button');
    back.className = 'calib-flow-back';
    back.textContent = '‹ Calibration';
    back.addEventListener('click', () => this.renderMenu());
    bar.appendChild(back);
    const ft = document.createElement('span');
    ft.className = 'calib-flow-title';
    ft.textContent = 'Payload Configuration';
    bar.appendChild(ft);
    this.content.appendChild(bar);

    const warn = document.createElement('div');
    warn.className = 'calib-warn';
    warn.textContent = PAYLOAD_TIP;
    this.content.appendChild(warn);

    const card = document.createElement('div');
    card.className = 'calib-panel payload-panel';

    const img = document.createElement('img');
    img.className = 'calib-img';
    img.src = '/calib/ic_load_dog.png';
    img.alt = '';
    card.appendChild(img);

    const inputs = new Map<string, { field: PayloadField; input: HTMLInputElement }>();
    for (const g of PAYLOAD_GROUPS) {
      const group = document.createElement('div');
      group.className = 'payload-group';
      const gt = document.createElement('div');
      gt.className = 'payload-group-title';
      gt.textContent = g.title;
      group.appendChild(gt);
      const rows = document.createElement('div');
      rows.className = 'payload-fields';
      for (const f of g.fields) {
        const row = document.createElement('label');
        row.className = 'payload-field';
        if (f.label) {
          const l = document.createElement('span');
          l.className = 'payload-field-label';
          l.textContent = f.label;
          row.appendChild(l);
        }
        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'payload-input';
        input.min = String(f.min);
        input.max = String(f.max);
        input.step = String(10 ** -f.decimals);
        input.value = (0).toFixed(f.decimals);
        input.title = `${f.min} ~ ${f.max}`;
        input.addEventListener('input', () => input.classList.remove('invalid'));
        row.appendChild(input);
        const u = document.createElement('span');
        u.className = 'payload-field-unit';
        u.textContent = f.unit;
        row.appendChild(u);
        rows.appendChild(row);
        inputs.set(f.key, { field: f, input });
      }
      group.appendChild(rows);
      card.appendChild(group);
    }

    const status = document.createElement('div');
    status.className = 'calib-status';
    card.appendChild(status);

    const btns = document.createElement('div');
    btns.className = 'payload-btns';
    const resetBtn = document.createElement('button');
    resetBtn.className = 'calib-action-btn';
    resetBtn.textContent = 'Reset';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'calib-action-btn';
    saveBtn.textContent = 'Save';
    btns.appendChild(resetBtn);
    btns.appendChild(saveBtn);
    card.appendChild(btns);
    this.content.appendChild(card);

    const setBusy = (busy: boolean) => {
      resetBtn.disabled = busy;
      saveBtn.disabled = busy;
      back.disabled = busy;
    };
    const show = (vals: Record<string, number>) => {
      for (const { field, input } of inputs.values()) {
        input.value = (vals[field.key] ?? 0).toFixed(field.decimals);
        input.classList.remove('invalid');
      }
    };

    const load = async (): Promise<boolean> => {
      const r = await this.cb.getConfig(PAYLOAD_NAME);
      if (r.code === 8202) {
        show({});                    // nothing stored yet: initial configuration
        return true;
      }
      const vals = r.code === 0 ? parsePayload(r.data) : null;
      if (!vals) {
        status.className = 'calib-status error';
        status.textContent = r.code === -1
          ? 'The robot did not answer.'
          : `Could not read the payload configuration (code ${r.code}).`;
        return false;
      }
      show(vals);
      return true;
    };

    const save = async () => {
      const vals: Record<string, number> = {};
      for (const { field, input } of inputs.values()) {
        const v = Number(input.value);
        if (input.value.trim() === '' || !Number.isFinite(v) || v < field.min || v > field.max) {
          input.classList.add('invalid');
          input.focus();
          status.className = 'calib-status error';
          status.textContent = `Enter a value from ${field.min} to ${field.max}.`;
          return;
        }
        vals[field.key] = Number(v.toFixed(field.decimals));
      }
      // Same text the app writes (Gson floats: always a decimal point, e.g. 0.0).
      const f = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
      const arr = (...n: number[]) => `[${n.map(f).join(',')}]`;
      const content =
        `{"mass":${f(vals.mass)},"com_to_body":${arr(vals.com_x, vals.com_y, vals.com_z)},` +
        `"com_inertial_xx_yy_zz":${arr(vals.i_xx, vals.i_yy, vals.i_zz)},` +
        `"com_inertial_xy_xz_yz":${arr(vals.i_xy, vals.i_xz, vals.i_yz)}}`;
      setBusy(true);
      status.className = 'calib-status running';
      status.textContent = 'Saving…';
      const r = await this.cb.setConfig(PAYLOAD_NAME, content);
      if (r.code !== 0) {
        setBusy(false);
        status.className = 'calib-status error';
        status.textContent = r.code === -1 ? 'Execution Failed (no answer).' : `Execution Failed (code ${r.code}).`;
        return;
      }
      const ok = await load();      // re-read what the robot stored, as the app does
      setBusy(false);
      if (ok) {
        status.className = 'calib-status confirm';
        status.textContent = 'Saved. Please restart the robot dog to apply the configuration.';
      }
    };

    // App parity: Reset zeroes every field and saves straight away.
    resetBtn.addEventListener('click', () => {
      show({});
      void save();
    });
    saveBtn.addEventListener('click', () => void save());

    setBusy(true);
    status.className = 'calib-status running';
    status.textContent = 'Loading…';
    if (await load()) {
      status.className = 'calib-status';
      status.textContent = '';
    }
    setBusy(false);
  }

  private renderSuccess(flow: Flow): void {
    this.stopLive();
    this.content.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'calib-success';

    const tick = document.createElement('div');
    tick.className = 'calib-success-tick';
    tick.textContent = '✓';
    box.appendChild(tick);

    const t = document.createElement('div');
    t.className = 'calib-success-title';
    t.textContent = 'Calibration successful';
    box.appendChild(t);

    if (flow.successDesc) {
      const d = document.createElement('div');
      d.className = 'calib-success-desc';
      d.textContent = flow.successDesc;
      box.appendChild(d);
    }

    const done = document.createElement('button');
    done.className = 'calib-action-btn';
    done.textContent = 'Done';
    done.addEventListener('click', () => this.renderMenu());
    box.appendChild(done);

    this.content.appendChild(box);
  }
}
