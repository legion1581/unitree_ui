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
 */

/** Result of a calibration command: ok, or a human message for the failure. */
export interface CalibrationCallbacks {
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
}

/** A config_service response: status code (-1 = timeout / not sent) and data. */
export interface ConfigResult {
  code: number;
  data?: unknown;
}

/** One action in a step's sequence: a thunk plus the message to show if it fails. */
interface CmdStep {
  run: () => Promise<boolean>;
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
}

type FlowKind = 'leg' | 'imu';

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

export class CalibrationPage {
  private container: HTMLElement;
  private content: HTMLElement;
  private cb: CalibrationCallbacks;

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
    this.container.remove();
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

  // ── Screens ───────────────────────────────────────────────────────

  private renderMenu(): void {
    this.content.innerHTML = '';

    const warn = document.createElement('div');
    warn.className = 'calib-warn';
    warn.textContent = ASK;
    this.content.appendChild(warn);

    const grid = document.createElement('div');
    grid.className = 'calib-menu';

    grid.appendChild(this.menuCard(
      'Body Calibration',
      'Zero the leg joints. Needs the physical calibration ruler.',
      '/calib/leg_standard_1.png',
      () => this.startFlow('leg'),
    ));
    grid.appendChild(this.menuCard(
      'IMU Calibration',
      'Correct the IMU mounting offset so the robot reads level.',
      '/calib/ic_imu_dog.png',
      () => this.startFlow('imu'),
    ));
    grid.appendChild(this.menuCard(
      'Payload Configuration',
      'Mass, centre of mass and inertia of an added payload, for motion control.',
      '/calib/ic_load_dog.png',
      () => { if (this.cb.isConnected()) void this.renderPayload(); },
    ));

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

  private startFlow(kind: FlowKind): void {
    if (!this.cb.isConnected()) {
      this.renderMenu();
      return;
    }
    const panels = kind === 'leg' ? this.legPanels() : this.imuPanels();
    this.renderPanel(kind, panels, 0);
  }

  private renderPanel(kind: FlowKind, panels: Panel[], index: number): void {
    const panel = panels[index];
    this.content.innerHTML = '';

    const flowTitle = kind === 'leg' ? 'Body Calibration' : 'IMU Calibration';

    const bar = document.createElement('div');
    bar.className = 'calib-flow-bar';
    const back = document.createElement('button');
    back.className = 'calib-flow-back';
    back.textContent = '‹ Calibration';
    back.addEventListener('click', () => this.renderMenu());
    bar.appendChild(back);
    const ft = document.createElement('span');
    ft.className = 'calib-flow-title';
    ft.textContent = flowTitle;
    bar.appendChild(ft);
    if (panel.label) {
      const chip = document.createElement('span');
      chip.className = 'calib-step-chip';
      chip.textContent = panel.label;
      bar.appendChild(chip);
    }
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

    // Pose check (the app's confirm dialog), shown in the page instead of a
    // browser dialog: the first press shows the question, the second runs.
    let confirmed = !panel.confirm;
    const cancel = document.createElement('button');
    cancel.className = 'calib-cancel-btn';
    cancel.textContent = 'Cancel';
    cancel.style.display = 'none';
    card.appendChild(cancel);
    cancel.addEventListener('click', () => {
      confirmed = false;
      cancel.style.display = 'none';
      status.className = 'calib-status';
      status.textContent = '';
      btn.textContent = panel.button;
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
        this.renderPanel(kind, panels, index + 1);
        return;
      }

      btn.disabled = true;
      back.disabled = true;
      status.className = 'calib-status running';
      status.textContent = 'Working…';

      const errMsg = await this.runSequence(panel.cmds);

      if (errMsg) {
        btn.disabled = false;
        back.disabled = false;
        status.className = 'calib-status error';
        status.textContent = errMsg;
        btn.textContent = 'Retry';
        return;
      }

      if (panel.terminal) {
        this.renderSuccess(kind);
      } else {
        this.renderPanel(kind, panels, index + 1);
      }
    });

    this.content.appendChild(card);
  }

  /** Run commands in order; return the first failure's message, or null if all passed. */
  private async runSequence(cmds: CmdStep[]): Promise<string | null> {
    for (const c of cmds) {
      let ok = false;
      try {
        ok = await c.run();
      } catch {
        ok = false;
      }
      if (!ok) return c.err;
    }
    return null;
  }

  // ── Payload Configuration ─────────────────────────────────────────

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

  private renderSuccess(kind: FlowKind): void {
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

    const d = document.createElement('div');
    d.className = 'calib-success-desc';
    d.textContent =
      `Power-cycle the robot for the ${kind === 'imu' ? 'IMU ' : ''}calibration data to take effect.`;
    box.appendChild(d);

    const done = document.createElement('button');
    done.className = 'calib-action-btn';
    done.textContent = 'Done';
    done.addEventListener('click', () => this.renderMenu());
    box.appendChild(done);

    this.content.appendChild(box);
  }
}
