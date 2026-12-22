/**
 * Go2 Calibration page — Body (joint) + IMU calibration.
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
 */

/** Result of a calibration command: ok, or a human message for the failure. */
export interface CalibrationCallbacks {
  onBack: () => void;
  /** Fire motion_switcher RELEASE_MOTION (api_id 1003). Resolves true on code==0. */
  releaseMotion: () => Promise<boolean>;
  /** Fire a bashrunner script line. Resolves true on code==0. */
  runScript: (scriptLine: string) => Promise<boolean>;
  /** True while the WebRTC data channel is connected. */
  isConnected: () => boolean;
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
  /** Confirm dialog text shown before running (IMU pose check). Optional. */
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

    btn.addEventListener('click', async () => {
      if (panel.confirm && !window.confirm(panel.confirm)) return;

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
