import type { ConnectionCallbacks, ConnectionConfig, ConnectionState, DataChannelMessage } from '../types';
import { ConnectionPanel } from './connection-panel';
import { Joystick } from './components/joystick';
import { GamepadManager } from './components/gamepad-manager';
import { NavBar } from './components/status-bar';
import { ActionBar, G1_STATE, g1ModeToState, r1ModeToState, go2DecodeState, go2McfSeedState,
  GO2_MCF_SEED_STATES, G1_STATE_API_ID, R1_FSM_ERRORS, as2DecodeState, AS2_CMD, type RobotAction,
  G1_RELEASE_PARAM, G1_WELCOME_DANCE_ID, isG1V153, setG1FirmwareVersion } from './components/action-bar';
import { PipCamera } from './components/pip-camera';
import { EmergencyStop, type InputSource } from './components/side-buttons';
import { SettingsDrawer } from './components/settings-drawer';
import { StatusPage } from './components/status-page';
import { ServicesPage, type ServiceEntry } from './components/services-page';
import { SettingsPage, type SettingsState } from './components/settings-page';
import { GO2_AUDIO_API, G1_AUDIO_API } from './components/audio-player';
import { MappingPage } from './components/mapping-page';
import { TeachingPage, type TeachAction } from './components/teaching-page';
import { AccountPage } from './components/account-page';
import { BtStatusIcon, type BluetoothStatus } from './components/bt-status-icon';
import { BtPage } from './components/bt-page';
import { platform } from '../platform';
import { AppSettingsPage } from './components/app-settings-page';
import { log } from './logger';
import { ThemeToggle } from './components/theme-toggle';
import { AccountStatusIcon } from './components/account-status-icon';
import { btBackend } from '../api/bt-backend';
import { cloudApi, CONNECT_FAMILIES, isG1Family, isExplorerFamily } from '../api/unitree-cloud';
import { theme } from './theme';
import { connectLocal } from '../connection/local-connector';
import { promptAesKey } from './components/aes-key-prompt';
import { connectRemote, loginWithEmail } from '../connection/remote-connector';
import { DataChannelHandler } from '../protocol/data-channel';
import { RTC_TOPIC, SPORT_CMD, DATA_CHANNEL_TYPE, G1_TEACH_API, G1_SPORT_DAMP } from '../protocol/topics';
import { ErrorStore } from '../protocol/error-store';
import { ErrorsBadge } from './components/errors-badge';
import { ErrorToastHost } from './components/error-toast';
import { ErrorsPage } from './components/errors-page';
import { UnistorePage, type StoreRobotEvent, type StoreRobotReply } from './components/unistore-page';
import { BenbenPage, type GptFeedback } from './components/benben-page';
import { G1SlamPage, G1_SLAM_TOPIC, G1_SLAM_SUB_TOPICS, type SlamReply } from './components/g1-slam-page';
import { CalibrationPage } from './components/calibration-page';
import { AudioRecorder, convertFileToWav } from './audio-recorder';
import type { WebRTCConnection } from '../connection/webrtc';
import type { Scene3D } from './scene/scene';

type Screen = 'landing' | 'connection' | 'hub' | 'control' | 'status' | 'services' | 'settings' | 'app-settings' | 'mapping' | 'account' | 'bt' | 'errors' | 'teaching' | 'unistore' | 'calibration' | 'benben' | 'g1slam';

/** Translate raw connector errors into user-facing messages. The G1
 *  RockChip accepts a single WebRTC client at a time — 429 on con_ing
 *  almost always means the Unitree app or a previous browser tab is
 *  still holding the session. 504 fires while the FSM is mid-transition.
 *  Anything else is passed through verbatim. */
function friendlyConnectError(raw: string): string {
  if (/HTTP 429/.test(raw)) {
    return 'Robot busy: another WebRTC client is already connected. Close the Unitree app (or any other tab connected to this robot), wait ~5 seconds, then retry.';
  }
  if (/HTTP 504/.test(raw)) {
    return 'Robot is mid-transition (504 from RockChip). Wait a few seconds for the FSM to settle, then retry.';
  }
  if (/HTTP 403/.test(raw)) {
    return 'Robot refused the connection (403). Check the serial number and AES key.';
  }
  if (/Device rejected/i.test(raw)) {
    return 'Robot rejected the connection — another client may be connected.';
  }
  return raw;
}

// Robot temperatures are transported as signed bytes but often arrive as
// unsigned (0-255). The official webview reinterprets anything > 127 as
// negative (x - 256) — matches index-CtgArt9k.js m(x). Keeps sub-zero
// readings correct and clamps garbage frames.
function signByte(t: number): number {
  return t > 127 ? t - 256 : t;
}


/** Go2 sport commands the AI module registers only when the configured payload
 *  (sport_payload_json mass) is 1 kg or less: FrontFlip, LeftFlip, 2042, BackFlip,
 *  HandStand, FreeBound, FreeJump, FreeAvoid, BackStand, CrossStep, 2058, RageMode. */
const GO2_PAYLOAD_GATED_APIS = new Set<number>([
  SPORT_CMD.FrontFlip, SPORT_CMD.LeftFlip, 2042, SPORT_CMD.BackFlip, SPORT_CMD.HandStand,
  SPORT_CMD.FreeBound, SPORT_CMD.FreeJump, SPORT_CMD.FreeAvoid, SPORT_CMD.BackStand,
  SPORT_CMD.CrossStep, 2058, SPORT_CMD.RageMode,
]);
export class App {
  private root: HTMLElement;
  private currentScreen: Screen = 'landing';
  // True when the user is in Account Manager via the landing screen (not via
  // the in-connection hub). Drives where the back button returns to.
  private accountFromLanding = false;

  // Connection state (persists across screens)
  private connectionPanel: ConnectionPanel | null = null;
  private webrtc: WebRTCConnection | null = null;
  private dataHandler: DataChannelHandler | null = null;
  private videoStream: MediaStream | null = null;
  private connectionConfig: ConnectionConfig | null = null;

  // Control UI components
  private navBar: NavBar | null = null;
  private pipCamera: PipCamera | null = null;
  private controlUi: HTMLElement | null = null;
  private actionBar: ActionBar | null = null;
  private scene3d: Scene3D | null = null;
  // Control-view chrome: the settings icon in the navbar opens this
  // drawer, which also hosts BT-remote / gamepad selection (replaces
  // the old SettingBar and the standalone input-source picker).
  private settingsDrawer: SettingsDrawer | null = null;

  // Audio support
  private audioEl: HTMLAudioElement | null = null;
  private pttActive = false;
  private audioRecorder: AudioRecorder | null = null;
  private audioMonitorActive = false;
  /** In-flight audiohub requests keyed by request id → response resolver. */
  private audioPending = new Map<number, (data: unknown) => void>();
  /** In-flight arm (G1 teaching) requests keyed by request id → resolver.
   *  Resolves with { code, data } so callers can branch on the status code. */
  private armPending = new Map<number, (r: { code: number; data: unknown }) => void>();
  /** mcf only: sport request id → go2State to seed into go2McfLast once the send
   *  is acked with code 0 (the app's sQ for Lock/Run/StaticWalk/Endurance). */
  private mcfSeedPending = new Map<number, string>();
  private teachingPage: TeachingPage | null = null;
  /** G1 rt/arm/action/state: the mimic gesture playing (id 0 = none) and
   *  whether it is holding its pose. Firmware ≥ 1.5.3 only. */
  private g1ArmAction: { id: number; holding: boolean } = { id: 0, holding: false };
  /** 1 Hz keepalive sent while recording a teaching action (api 7110,
   *  action_name:"") — the robot stops recording if it goes silent. */
  private teachHeartbeat = 0;
  /** Last successful audio-list (api 1001) response, warmed on connect so the
   *  player can render instantly on open instead of waiting for the robot. */
  private audioListCache: unknown = null;

  // Status page
  private statusPage: StatusPage | null = null;

  // Services page
  private servicesPage: ServicesPage | null = null;
  // Settings page (hub-side duplicate of the WebView SettingBar +
  // APK-only Data > Remote Control and Data > Permission surfaces).
  private settingsPage: SettingsPage | null = null;
  private settingsState: SettingsState = {
    radarOn: false,
    lidarOn: true,
    volume: 0,
    brightness: 0,
    waistLocked: false,
    remoteSwitchOn: false,
    remoteId: '',
    internetRemoteOn: false,
    inputSources: [],
    activeInputSourceId: null,
  };
  private mappingPage: MappingPage | null = null;
  private calibrationPage: CalibrationPage | null = null;
  /** R1 calibration inputs: lowstate mode_machine, lowstate IMU (Crotch) and rt/lf/secondary_imu (Body). */
  private r1ModeMachine: number | null = null;
  private r1LowImu: { rpy: number[]; temp?: number } | null = null;
  private r1SecondaryImu: { rpy: number[]; temp?: number } | null = null;
  /** Request id → resolver, for awaiting a single rt/api/*\/response by id
   *  (calibration drives bashrunner + motion_switcher steps sequentially and
   *  needs each step's success before firing the next). Resolved from
   *  logResponse, which sees every response before the per-topic handlers. */
  private reqAwaits: Map<number, (code: number, data: unknown) => void> = new Map();
  private accountPage: AccountPage | null = null;
  private serviceEntries: ServiceEntry[] = [];
  private serviceReportTimer: ReturnType<typeof setInterval> | null = null;

  // Joystick state
  private joystickState = { lx: 0, ly: 0, rx: 0, ry: 0 };
  private joystickTimer: ReturnType<typeof setInterval> | null = null;
  /** Number of zero-publish ticks remaining after a joystick release.
   *  We need to publish one final zero (or a few, in case the data
   *  channel drops one) so the robot cancels its last velocity command.
   *  Without this, idle-publish suppression strands the robot on the
   *  last non-zero command and it keeps walking. */
  private joystickReleaseTicks = 0;
  private static readonly JOYSTICK_RELEASE_TICKS = 4;

  // Robot fault tracking — single store, lives across reconnects; cleared on disconnect.
  private errorStore = new ErrorStore(() => cloudApi.connectFamily);
  private errorToastHost: ErrorToastHost | null = null;
  private errorsBadgeFloating: ErrorsBadge | null = null;
  private errorsPage: ErrorsPage | null = null;
  private unistorePage: UnistorePage | null = null;
  private benbenPage: BenbenPage | null = null;
  private g1SlamPage: G1SlamPage | null = null;
  // action_store (UniStore) requests awaiting a response, by request id.
  private storePending = new Map<number, {
    resolve: (r: StoreRobotReply) => void;
    reject: (e: Error) => void;
    timer: number;
  }>();
  // Last G1 lowstate mode_machine (4 = 23-DOF, 5/6 = 29-DOF) for the
  // UniStore body-compatibility check.
  private g1ModeMachine: number | null = null;

  // Bluetooth status (persistent across screens)
  private btStatusIcon: BtStatusIcon | null = null;
  private themeToggle: ThemeToggle | null = null;
  private accountStatusIcon: AccountStatusIcon | null = null;
  private btStatus: BluetoothStatus = {
    robotConnected: false, robotAddress: '',
    remoteConnected: false, remoteName: '', remoteAddress: '',
  };

  // Active input-source state (BT relay or USB/HID gamepad — mutually
  // exclusive; null = on-screen joysticks).
  private activeSourceId: string | null = null;
  private relayUnsub: (() => void) | null = null;
  private relayState: { lx: number; ly: number; rx: number; ry: number; keys: number; at: number } | null = null;
  /** The remote sends 20 packets a second. */
  private static readonly RELAY_STALE_MS = 400;
  private leftJoystickWrap: HTMLElement | null = null;
  private rightJoystickWrap: HTMLElement | null = null;
  private btPage: BtPage | null = null;
  private appSettingsPage: AppSettingsPage | null = null;
  // True when BT page is reached via the landing tile (vs the hub).
  // Drives where the back button returns to (mirrors accountFromLanding).
  private btFromLanding = false;

  // Gamepad (USB / wired / Xbox / etc.) detection state
  private gamepadManager: GamepadManager | null = null;
  private gamepadConnected = false;
  private gamepadName = '';

  // Robot state (accumulated from topic messages)
  private robotState: import('./components/status-page').RobotStatus = {
    batteryPercent: 0,
    batteryCurrent: 0,
    batteryVoltage: 0,
    batteryCycles: 0,
    batteryTemp: 0,
    motorStates: [],
    networkType: '',
    footForce: [],
    imuTemp: 0,
    mode: 0,
    gaitType: 0,
    position: [0, 0, 0],
    velocity: [0, 0, 0],
    firmwareVersion: '',
    motionMode: '',
    lidarState: '',
    selfTestResults: [],
  };

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = '';
    root.className = 'app-root';

    // Eager theme init — applies data-theme attribute to <html> so CSS picks it up
    theme();

    // Persistent theme toggle (sun/moon) next to the BT icon
    this.themeToggle = new ThemeToggle(document.body);

    // Persistent account-status indicator — leftmost of the three icons.
    // Pure status display: hover for tooltip, no click action.
    this.accountStatusIcon = new AccountStatusIcon(document.body);

    // Persistent error toast host + floating error badge. The toast host renders
    // bottom-right slide-in notifications on `add_error` deltas (snapshot replays
    // are silent). The floating badge appears top-right whenever the active error
    // set is non-empty, except on the control screen where the inline NavBar
    // badge takes over.
    this.errorToastHost = new ErrorToastHost(document.body, this.errorStore);
    this.errorsBadgeFloating = new ErrorsBadge(document.body, this.errorStore, 'floating');

    // Persistent Bluetooth status icon (mounted on document.body so it survives
    // screen changes). Hidden on the control view where the relay icon takes over.
    if (platform.hasBle) this.btStatusIcon = new BtStatusIcon(document.body);
    this.btStatusIcon?.onStatusChange((s) => {
      this.btStatus = s;
      // Update mapping page's inline BT icon if present.
      this.mappingPage?.setBtStatus(s);
      // BT-remote / gamepad list now also lives in the Settings page +
      // drawer (BT Remote section), so refresh on every status change
      // rather than only on the control screen.
      this.refreshInputSources();
      // If the active BT remote dropped out, fall back to on-screen joysticks.
      if (!s.remoteConnected && this.activeSourceId?.startsWith('bt:')) {
        this.setActiveInputSource(null);
      }
    });

    // Auto-login: if a token is in localStorage, restore it and refresh
    // proactively so the persistent account-status icon shows the right
    // state on first paint of the landing screen. Also prime the local
    // AES-128 key cache from device/bind/list so WebRTC connect can
    // skip the manual key prompt later.
    if (cloudApi.loadSession()) {
      void cloudApi.ensureFreshToken().then(async (ok) => {
        if (!ok) return;
        if (!cloudApi.user) {
          try { await cloudApi.getUserInfo(); } catch { /* ignore */ }
        }
        try { await cloudApi.listDevices(); } catch { /* ignore */ }
      });
    }

    // Background refresh — checks every 5 minutes whether the access
    // token is within 10 minutes of expiry, and rolls it over if so.
    // Without this, the only refresh path during a long session is the
    // 1001-on-request retry, which still leaves the token expired
    // between requests. ensureFreshToken short-circuits when there's
    // no session, so this is safe to leave running across logout.
    setInterval(() => { void cloudApi.ensureFreshToken(); }, 5 * 60 * 1000);

    // Visibilitychange hook — if the tab was hidden for over a minute,
    // refresh on return. Covers laptop-sleep and long-background-tab
    // cases where the 5-minute timer was throttled/paused by the browser.
    let lastHiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAt = Date.now();
      } else if (lastHiddenAt && Date.now() - lastHiddenAt > 60 * 1000) {
        lastHiddenAt = 0;
        void cloudApi.ensureFreshToken();
      }
    });

    // USB / wired gamepad detection (Gamepad API). Long-lived: scans for
    // pads across reconnects, so we only tear it down when the page unloads.
    this.gamepadManager = new GamepadManager((connected, id) => {
      this.gamepadConnected = connected;
      this.gamepadName = id;
      // Refresh on every change — Settings page + drawer both render
      // the BT-remote list, not just the control view.
      this.refreshInputSources();
      // If the active gamepad disappeared, fall back to on-screen joysticks.
      if (!connected && this.activeSourceId?.startsWith('gamepad:')) {
        this.setActiveInputSource(null);
      }
    });
    window.addEventListener('beforeunload', () => this.gamepadManager?.destroy());

    this.showLandingScreen();
  }

  // ── Screen Navigation ──

  private showLandingScreen(): void {
    this.currentScreen = 'landing';
    this.accountFromLanding = false;
    this.btFromLanding = false;
    this.root.innerHTML = '';
    this.root.className = 'app-root landing-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    const wrap = document.createElement('div');
    wrap.className = 'landing-container';

    const title = document.createElement('h2');
    title.className = 'landing-title';
    title.textContent = 'Unitree UI';
    const version = document.createElement('span');
    version.className = 'landing-version';
    version.textContent = `v${__APP_VERSION__}`;
    title.appendChild(version);
    wrap.appendChild(title);

    const models = document.createElement('div');
    models.className = 'landing-models';
    models.textContent = CONNECT_FAMILIES.join(' · ');
    wrap.appendChild(models);

    const tiles = document.createElement('div');
    tiles.className = 'landing-tiles';

    const connectBtn = document.createElement('button');
    connectBtn.className = 'hub-btn hub-btn-primary';
    connectBtn.innerHTML = `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg><span>Connect</span>`;
    connectBtn.addEventListener('click', () => this.showConnectionScreen());
    tiles.appendChild(connectBtn);

    const acctBtn = document.createElement('button');
    acctBtn.className = 'hub-btn hub-btn-secondary';
    acctBtn.innerHTML = `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg><span>Account Manager</span>`;
    acctBtn.addEventListener('click', () => {
      this.accountFromLanding = true;
      this.showAccountScreen();
    });
    tiles.appendChild(acctBtn);

    const btBtn = document.createElement('button');
    btBtn.className = 'hub-btn hub-btn-secondary';
    btBtn.innerHTML = `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 6.5 17.5 17.5 12 23V1l5.5 5.5L6.5 17.5"/></svg><span>Bluetooth</span>`;
    btBtn.addEventListener('click', () => {
      this.btFromLanding = true;
      this.showBtScreen();
    });
    if (platform.hasBle) tiles.appendChild(btBtn);

    const settingsBtn = document.createElement('button');
    settingsBtn.className = 'hub-btn hub-btn-secondary';
    settingsBtn.innerHTML = `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span>Settings</span>`;
    settingsBtn.addEventListener('click', () => this.showAppSettingsScreen());
    tiles.appendChild(settingsBtn);

    wrap.appendChild(tiles);
    this.root.appendChild(wrap);
  }

  private showConnectionScreen(): void {
    this.currentScreen = 'connection';
    this.root.innerHTML = '';
    this.applyConnectionFamilyClass();
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    const modal = document.createElement('div');
    modal.className = 'connection-modal';
    this.root.appendChild(modal);

    this.connectionPanel = new ConnectionPanel(
      modal,
      (config) => this.connect(config),
      () => this.showLandingScreen(),
      () => {
        this.accountFromLanding = true;
        this.showAccountScreen();
      },
      () => this.applyConnectionFamilyClass(),
    );
  }

  /** Set connection-screen background art to match the currently selected
   *  family. Called on screen entry and whenever the user toggles the
   *  Family pill on the cloud-prefs row. */
  private applyConnectionFamilyClass(): void {
    if (this.currentScreen !== 'connection') return;
    const familyMod = `connection-family-${cloudApi.connectFamily.toLowerCase()}`;
    this.root.className = `app-root connection-screen ${familyMod}`;
  }


  private showHubScreen(): void {
    this.currentScreen = 'hub';
    this.root.innerHTML = '';
    this.root.className = 'app-root hub-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    const hub = document.createElement('div');
    hub.className = 'hub-container';

    const isConnected = !!this.webrtc;
    const isRemoteMode = this.connectionConfig?.mode === 'STA-T';

    // Title + connection info — refreshed whenever the Remote-mode picker
    // changes so the header follows the currently selected robot.
    const title = document.createElement('h2');
    title.className = 'hub-title';
    hub.appendChild(title);

    const info = document.createElement('div');
    info.className = 'hub-info';
    hub.appendChild(info);

    const renderHeader = (): void => {
      const sn = this.connectionConfig?.serialNumber || '';
      const robotName = sn ? sn : (isConnected ? 'Connected' : 'Dashboard');
      title.textContent = robotName;

      const infoItems: string[] = [];
      if (sn) infoItems.push(`SN: ${sn}`);
      if (this.connectionConfig?.ip) infoItems.push(`IP: ${this.connectionConfig.ip}`);
      infoItems.push(`Mode: ${this.connectionConfig?.mode || 'N/A'}`);
      if (isConnected) infoItems.push('WebRTC: Connected');
      else if (isRemoteMode) infoItems.push('WebRTC: Not connected');
      info.textContent = infoItems.join(' | ');
    };
    renderHeader();

    // Remote auto-connects from the Connect screen, so the hub is always
    // shown post-validation — no per-mode WebRTC button or robot picker
    // here. Feature buttons render straight away for both Local and Remote.

    // ── Feature buttons ──
    const btnRow = document.createElement('div');
    btnRow.className = 'hub-buttons';
    const needsWebRTC = false;

    // WebView
    const controlBtn = document.createElement('button');
    controlBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-primary'}`;
    controlBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg><span>WebView</span>`;
    if (!needsWebRTC) controlBtn.addEventListener('click', () => this.showControlUi());
    else controlBtn.disabled = true;
    btnRow.appendChild(controlBtn);

    // Status
    const statusBtn = document.createElement('button');
    statusBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
    statusBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="9" x2="15" y2="9"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="12" y2="17"/></svg><span>Status</span>`;
    if (!needsWebRTC) statusBtn.addEventListener('click', () => this.showStatusScreen());
    else statusBtn.disabled = true;
    btnRow.appendChild(statusBtn);

    // Errors
    const errorsBtn = document.createElement('button');
    errorsBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
    errorsBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg><span>Errors</span>`;
    if (!needsWebRTC) errorsBtn.addEventListener('click', () => this.showErrorsScreen());
    else errorsBtn.disabled = true;
    btnRow.appendChild(errorsBtn);

    // Services
    const svcBtn = document.createElement('button');
    svcBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
    svcBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg><span>Services</span>`;
    if (!needsWebRTC) svcBtn.addEventListener('click', () => this.showServicesScreen());
    else svcBtn.disabled = true;
    btnRow.appendChild(svcBtn);

    // Settings — duplicate of the in-WebView SettingBar (radar / lidar /
    // lamp / volume / waist-lock). Lets the user tweak these from the hub
    // without entering the control view.
    const settingsBtn = document.createElement('button');
    settingsBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
    settingsBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg><span>Controls</span>`;
    if (!needsWebRTC) settingsBtn.addEventListener('click', () => this.showSettingsScreen());
    else settingsBtn.disabled = true;
    btnRow.appendChild(settingsBtn);

    // 3D LiDAR Mapping button — Go2 only. The G1 Explorer webview doesn't
    // expose any mapping UI even though the URDF includes a mid360 LiDAR
    // (verified against the decompiled APK 1.9.3 — pages/ has no mapping
    // chunk and the G1 series subscription path skips rt/utlidar/*).
    if (cloudApi.connectFamily === 'Go2') {
      const mapBtn = document.createElement('button');
      mapBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
      mapBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg><span>Mapping</span>`;
      if (!needsWebRTC) mapBtn.addEventListener('click', () => this.showMappingScreen());
      else mapBtn.disabled = true;
      btnRow.appendChild(mapBtn);
    }

    // SLAM — G1 only: map building, relocalization and point navigation over the
    // G1's unitree_slam (head Mid-360), the Explorer app's /newSlam page (EDU).
    if (cloudApi.connectFamily === 'G1') {
      const slamBtn = document.createElement('button');
      slamBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
      slamBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg><span>SLAM</span>`;
      if (!needsWebRTC) slamBtn.addEventListener('click', () => this.showG1SlamScreen());
      else slamBtn.disabled = true;
      btnRow.appendChild(slamBtn);
    }

    // BenBen — the robot's chat assistant over chat_go. Go2 and As2 are the Go
    // app's GPT page (As2 since Go app 2.1.0); R1, G1 and H2 are the Explorer app's gptSpeech, same api_id 1001
    // prompt and rt/gptflowfeedback reply, with the humanoid avatar and the
    // browser reading answers aloud.
    if (cloudApi.connectFamily === 'Go2' || cloudApi.connectFamily === 'R1' || cloudApi.connectFamily === 'G1' || cloudApi.connectFamily === 'H2' || cloudApi.connectFamily === 'As2') {
      const benBtn = document.createElement('button');
      benBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
      benBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><circle cx="9" cy="12" r="0.6" fill="currentColor"/><circle cx="12.5" cy="12" r="0.6" fill="currentColor"/><circle cx="16" cy="12" r="0.6" fill="currentColor"/></svg><span>BenBen</span>`;
      if (!needsWebRTC) benBtn.addEventListener('click', () => this.showBenbenScreen());
      else benBtn.disabled = true;
      btnRow.appendChild(benBtn);
    }

    // Demo Teaching — G1 only. Record arm/body trajectories on the robot and
    // play them back (native Explorer feature; Go2 has no equivalent). Ported
    // from com.unitree.g1_d.ui.teaching.* over the arm service (api 7106-7113).
    if (isG1Family(cloudApi.connectFamily)) {
      const teachBtn = document.createElement('button');
      teachBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
      teachBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10 12 5 2 10l10 5 10-5z"/><path d="M6 12v5c0 1.2 2.7 3 6 3s6-1.8 6-3v-5"/><line x1="22" y1="10" x2="22" y2="15"/></svg><span>Demo Teaching</span>`;
      if (!needsWebRTC) teachBtn.addEventListener('click', () => this.showTeachingScreen());
      else teachBtn.disabled = true;
      btnRow.appendChild(teachBtn);
    }

    // UniStore — G1 only. Unitree's shared app platform (needs G1 OTA ≥ 1.5.6
    // and Explorer ≥ 2.3.0 per the portal's own notice). Phase 1 embeds the
    // web portal; see unistore-page.ts.
    if (cloudApi.connectFamily === 'G1') {
      const storeBtn = document.createElement('button');
      storeBtn.className = `hub-btn ${needsWebRTC ? 'hub-btn-disabled' : 'hub-btn-secondary'}`;
      storeBtn.innerHTML = `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l1.5-5h15L21 9"/><path d="M3 9h18v2a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0V9z"/><path d="M5 13.5V20h14v-6.5"/><path d="M10 20v-4h4v4"/></svg><span>UniStore</span>`;
      if (!needsWebRTC) storeBtn.addEventListener('click', () => this.showUnistoreScreen());
      else storeBtn.disabled = true;
      btnRow.appendChild(storeBtn);
    }

    // Account Manager lives on the landing page now — no need to surface it
    // again on the hub. Going back to landing (via Disconnect) and clicking
    // Account Manager covers the same flow.

    hub.appendChild(btnRow);

    // Disconnect button — same for Local and Remote (auto-connect means
    // we're always connected here).
    const disconnectBtn = document.createElement('button');
    disconnectBtn.className = 'hub-btn-disconnect';
    disconnectBtn.textContent = 'Disconnect';
    disconnectBtn.addEventListener('click', () => this.disconnect());
    hub.appendChild(disconnectBtn);

    this.root.appendChild(hub);
  }

  private showControlUi(): void {
    this.currentScreen = 'control';
    this.root.innerHTML = '';
    this.root.className = 'app-root control-screen';
    this.btStatusIcon?.setVisible(false); this.themeToggle?.setVisible(false);
    this.accountStatusIcon?.setVisible(false);
    this.errorsBadgeFloating?.setVisible(false);

    // Overlay container
    this.controlUi = document.createElement('div');
    this.controlUi.className = 'control-overlay';
    this.root.appendChild(this.controlUi);

    this.init3DScene();

    // Nav bar (top) — back goes to hub. The settings icon at the right
    // opens the in-control settings drawer, which is now the sole entry
    // point for BT-remote / gamepad selection (replaces the old passive
    // BT icon and the separate input-source picker).
    // G1 has no WebRTC audio I/O: its firmware disables the megaphone api
    // (PTT) and never streams the mic over the audio track (confirmed — the
    // remote audio track stays muted=true, no media flows). So omit both the
    // PTT and the audio-monitor buttons on G1. The Audio Player (audiohub
    // library, over the data channel) still works on G1. Go2 keeps both.
    const audioNavCallbacks = isG1Family(cloudApi.connectFamily)
      ? {}
      : {
          onPttStart: () => this.onPttStart(),
          onPttEnd: () => this.onPttEnd(),
          onAudioMonitorStart: () => this.onAudioMonitorStart(),
          onAudioMonitorStop: () => this.onAudioMonitorStop(),
        };
    this.navBar = new NavBar(this.controlUi, () => this.goToHub(), this.errorStore, {
      onMenuClick: () => this.openSettingsDrawer(),
      ...audioNavCallbacks,
    });

    // PIP camera. The PIP bubble swaps the 3D scene and the camera between
    // main-view and pip on tap. G1 has no 3D scene (camera is the only
    // view), so the PIP would be empty in one mode and redundant in the
    // other — skip it on humanoid families.
    // As2 gets it with the first LiDAR map (showAs2Lidar).
    if (cloudApi.connectFamily === 'Go2') this.mountPipCamera();

    // Settings drawer — mounted on document.body so the slide-in
    // animation isn't clipped by the control overlay.
    this.settingsDrawer = new SettingsDrawer(this.settingsState, this.buildSettingsCallbacks());
    this.refreshInputSources();
    if (this.activeSourceId !== null) {
      // Active source still selected → keep on-screen joysticks hidden.
      if (this.leftJoystickWrap) this.leftJoystickWrap.style.visibility = 'hidden';
      if (this.rightJoystickWrap) this.rightJoystickWrap.style.visibility = 'hidden';
    }

    // Emergency stop
    new EmergencyStop(this.controlUi, (active) => this.sendStop(active));

    // Operation layout
    const opWrapper = document.createElement('div');
    opWrapper.className = 'operation-wrapper';

    const w1 = document.createElement('div');
    w1.className = 'wrapper-1';
    new Joystick(w1, (out) => {
      this.joystickState.lx = out.x;
      this.joystickState.ly = out.y;
    }, () => {
      this.joystickState.lx = 0;
      this.joystickState.ly = 0;
    });
    opWrapper.appendChild(w1);
    this.leftJoystickWrap = w1;

    const w2 = document.createElement('div');
    w2.className = 'wrapper-2';
    this.actionBar = new ActionBar(w2, (action) => {
      if (this.isEmergencyStopped()) { this.notifyEstopBlocked(); return; }
      if (!this.r1ClickGuard(action)) return;
      // Routing is per-row: G1 modes carry topic=SPORT_MOD with api_id=7101,
      // G1 upper-limb gestures carry topic=G1_ARM_REQUEST with api_id=7106,
      // Go2 rows have no topic and fall back to SPORT_MOD.
      const topic = action.topic ?? RTC_TOPIC.SPORT_MOD;
      // As2 toggle rows (side gaits, hand stand, biped stand): the Explorer
      // sends {"data":1} to enter and {"data":2} to leave when the robot is
      // already in that state.
      // G1 firmware ≥ 1.5.3: gestures are mimic motions that may need
      // releasing first (rt/arm/action/state) — see sendG1V153Action.
      if (cloudApi.connectFamily === 'G1' && isG1V153() && action.topic === RTC_TOPIC.SPORT_MOD) {
        void this.sendG1V153Action(action);
        return;
      }
      let param = action.param;
      if (action.as2Toggle) {
        const inState = this.actionBar?.currentQuadrupedState === action.go2State;
        param = `{"data":${inState ? 2 : 1}}`;
      }
      // publishRequestLogged opens a collapsed devtools group with the
      // structured request inside; the matching response comes through
      // logResponse() in handleTopicMessage.
      const reqId = this.publishRequestLogged(topic, action.apiId, param, {
        label: `action ${action.name}`,
        extra: {
          actionName: action.name,
          family: cloudApi.connectFamily,
          g1Key: action.g1Key ?? null,
        },
      });
      // mcf 1:1 (the app's sQ): Lock/Run/StaticWalk/Endurance report BalanceStand
      // in error_code, so the highlight only sticks if we seed go2McfLast on a
      // successful send. Track the request id; apply when its response acks 0.
      if (
        cloudApi.connectFamily === 'Go2' &&
        this.robotState.motionMode === 'mcf' &&
        reqId !== undefined &&
        action.go2State !== undefined &&
        GO2_MCF_SEED_STATES.has(action.go2State)
      ) {
        this.mcfSeedPending.set(reqId, action.go2State);
      }
    });
    opWrapper.appendChild(w2);

    const w3 = document.createElement('div');
    w3.className = 'wrapper-3';
    new Joystick(w3, (out) => {
      this.joystickState.rx = out.x;
      this.joystickState.ry = out.y;
    }, () => {
      this.joystickState.rx = 0;
      this.joystickState.ry = 0;
    });
    opWrapper.appendChild(w3);
    this.rightJoystickWrap = w3;

    this.controlUi.appendChild(opWrapper);

    this.startJoystickLoop();

    // Re-apply current battery / network state
    if (this.robotState.batteryPercent > 0) {
      this.navBar?.setBattery(this.robotState.batteryPercent);
    }
    if (this.robotState.networkType) {
      this.navBar?.setNetworkType(this.robotState.networkType);
    }

    // Fetch initial states
    if (isG1Family(cloudApi.connectFamily)) {
      // G1 volume is on the voice service; no head lamp (skip vui brightness).
      this.publishRequestLogged(RTC_TOPIC.VOICE, 1005, '', { label: 'voice/get-volume' });
    } else {
      this.publishRequestLogged(RTC_TOPIC.VUI, 1004, undefined, { label: 'vui/get-volume' });
      this.publishRequestLogged(RTC_TOPIC.VUI, 1006, undefined, { label: 'vui/get-brightness' });
    }
    if (cloudApi.connectFamily === 'Go2') {
      this.publishRequestLogged(RTC_TOPIC.OBSTACLES_AVOID, 1002, undefined, { label: 'obstacles_avoid/get-state' });
    }
  }

  private showStatusScreen(): void {
    this.currentScreen = 'status';
    this.root.innerHTML = '';
    this.root.className = 'app-root status-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.statusPage = new StatusPage(this.root, this.robotState, () => this.goToHub(), {
      mode: this.connectionConfig?.mode,
      ip: this.connectionConfig?.ip,
      serialNumber: this.connectionConfig?.serialNumber,
    });
  }

  private showServicesScreen(): void {
    this.currentScreen = 'services';
    this.root.innerHTML = '';
    this.root.className = 'app-root services-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.servicesPage = new ServicesPage(
      this.root,
      () => this.goToHub(),
      (name, enable) => this.toggleService(name, enable),
    );

    // Show cached service data if we have any
    if (this.serviceEntries.length > 0) {
      this.servicesPage.update(this.serviceEntries);
    }

    // Request a service list report (API 1002: SetReportFreq)
    this.requestServiceReport();
  }

  private showSettingsScreen(): void {
    this.currentScreen = 'settings';
    this.root.innerHTML = '';
    this.root.className = 'app-root settings-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.settingsPage = new SettingsPage(
      this.root,
      this.settingsState,
      () => this.goToHub(),
      this.buildSettingsCallbacks(),
    );

    this.probeSettingsState();
    this.refreshInputSources();
  }

  /** Go2 leg + IMU calibration, reached from the Controls (Settings) page.
   *  Mirrors the Unitree Go app's Body/IMU calibration flows. */
  private showCalibrationScreen(): void {
    this.currentScreen = 'calibration';
    this.calibrationPage?.destroy();
    this.root.innerHTML = '';
    this.root.className = 'app-root calibration-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.calibrationPage = new CalibrationPage(this.root, {
      family: cloudApi.connectFamily === 'R1' ? 'R1' : cloudApi.connectFamily === 'G1' ? 'G1'
        : cloudApi.connectFamily === 'As2' ? 'As2' : cloudApi.connectFamily === 'H2' ? 'H2' : 'Go2',
      onBack: () => this.showSettingsScreen(),
      releaseMotion: () => this.releaseMotionAwait(),
      runScript: (line: string) => this.runBashScriptAwait(line),
      getConfig: (name: string) => this.configRequestAwait(1002, { name }),
      setConfig: (name: string, content: string) => this.configRequestAwait(1001, { name, content }),
      isConnected: () => !!this.dataHandler,
      // R1 (Explorer 2.3.0 calibration): script response codes, raw requests, body variant, IMUs.
      runScriptCode: (line: string, timeoutMs?: number) =>
        this.awaitResponse(this.runBashScript(line), timeoutMs),
      request: (topic: string, apiId: number, param: unknown, timeoutMs?: number) =>
        this.awaitResponse(this.publishRequestLogged(topic, apiId, JSON.stringify(param),
          { label: `${topic.replace(/^rt\/api\//, '').replace(/\/request$/, '')} ${apiId}` }), timeoutMs),
      machineType: () => (cloudApi.connectFamily === 'G1' ? this.g1ModeMachine : this.r1ModeMachine),
      // As2 has one IMU (lowstate imu_state), shown as the app's "Body IMU".
      imu: () => (cloudApi.connectFamily === 'As2'
        ? { body: this.r1LowImu, crotch: null }
        : { body: this.r1SecondaryImu, crotch: this.r1LowImu }),
    });
  }

  /** Single source of truth for the SettingsCallbacks bundle. Both the
   *  hub Settings page and the in-control drawer use this so the same
   *  controls live in both places. */
  private buildSettingsCallbacks() {
    return {
      family: cloudApi.connectFamily,
      onRadarToggle: (enabled: boolean) => this.sendRadarToggle(enabled),
      onLidarToggle: (enabled: boolean) => this.sendLidarToggle(enabled),
      onLampSet: (level: number) => this.sendLamp(level),
      onLedSet: (color: string, blink: boolean) => this.sendLed(color, blink),
      onLedOff: () => this.sendLedOff(),
      onVolumeSet: (level: number) => this.sendVolume(level),
      onWaistLockToggle: (lock: boolean) => this.sendWaistLock(lock),
      onRemoteSwitchToggle: (on: boolean) => this.sendRemoteSwitch(on),
      onRemoteIdSet: (id: string) => this.sendRemoteIdSet(id),
      onInternetRemoteToggle: (on: boolean) => this.sendInternetRemote(on),
      onInputSourceSelect: (id: string | null) => this.setActiveInputSource(id),
      // Go2 leg + IMU calibration (Unitree Go app parity). Quadruped only.
      onOpenCalibration: cloudApi.connectFamily === 'Go2' || cloudApi.connectFamily === 'R1' || cloudApi.connectFamily === 'G1'
        || cloudApi.connectFamily === 'As2' || cloudApi.connectFamily === 'H2'
        ? () => this.showCalibrationScreen() : undefined,
      // H2 has no audiohub service over WebRTC (requests time out), so no
      // Audio Player there.
      audio: cloudApi.connectFamily === 'H2' ? undefined : {
        api: isG1Family(cloudApi.connectFamily) ? G1_AUDIO_API : GO2_AUDIO_API,
        publishRequest: (apiId: number, payload: string) => this.publishAudioRequest(apiId, payload),
        getCachedList: () => this.audioListCache,
        onRecordStart: () => this.onAudioPlayerRecordStart(),
        onRecordStop: (onProgress: (pct: number) => void) => this.onAudioPlayerRecordStop(onProgress),
        onUploadFile: (file: File, onProgress: (pct: number) => void) =>
          this.handleAudioUpload(file, onProgress),
      },
    };
  }

  /** Fire the GETs that populate the Settings page / drawer:
   *   - VUI 1004/1006   → volume / brightness
   *   - OBSTACLES 1002  → obstacle-avoid (Go2)
   *   - rm_con 1001     → internet remote permission
   *   - get_rfpower.sh  → BLE remote-control radio state (Go2)
   *
   *  Used on Settings-page entry and on every drawer open. */
  private probeSettingsState(): void {
    if (isG1Family(cloudApi.connectFamily)) {
      // G1's speaker volume is on the voice service (GET 1005); vui 1004
      // never answers on G1. G1 has no head lamp, so skip vui brightness.
      this.publishRequestLogged(RTC_TOPIC.VOICE, 1005, '', { label: 'voice/get-volume' });
    } else {
      this.publishRequestLogged(RTC_TOPIC.VUI, 1004, undefined, { label: 'vui/get-volume' });
      this.publishRequestLogged(RTC_TOPIC.VUI, 1006, undefined, { label: 'vui/get-brightness' });
    }
    if (cloudApi.connectFamily === 'Go2') {
      this.publishRequestLogged(RTC_TOPIC.OBSTACLES_AVOID, 1002, undefined, { label: 'obstacles_avoid/get-state' });
    }
    this.publishRequestLogged(RTC_TOPIC.PERMISSION_NET, 1001, undefined, { label: 'permission_net/get' });
    if (cloudApi.connectFamily === 'Go2') {
      this.runBashScript('get_rfpower.sh');
    }
  }

  private openSettingsDrawer(): void {
    if (!this.settingsDrawer) return;
    // Push the latest cached state into the drawer before opening so
    // toggles aren't stale, then probe the dog for fresh values.
    this.settingsDrawer.setState(this.settingsState);
    this.settingsDrawer.open();
    this.settingsDrawer.refreshAudio();
    this.probeSettingsState();
  }

  private showErrorsScreen(): void {
    this.currentScreen = 'errors';
    this.root.innerHTML = '';
    this.root.className = 'app-root errors-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.errorsPage = new ErrorsPage(this.root, this.errorStore, () => this.goToHub());
  }

  private showG1SlamScreen(): void {
    this.currentScreen = 'g1slam';
    this.root.innerHTML = '';
    this.root.className = 'app-root g1slam-screen';
    this.btStatusIcon?.setVisible(false); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(false);
    this.errorsBadgeFloating?.setVisible(true);

    this.g1SlamPage?.destroy();
    this.g1SlamPage = new G1SlamPage(this.root, {
      request: async (apiId: number, data: unknown, timeoutMs?: number): Promise<SlamReply | null> => {
        const param = data === undefined ? '' : JSON.stringify({ data });
        const r = await this.awaitResponse(this.publishRequestLogged(G1_SLAM_TOPIC.request, apiId, param,
          { label: `slam_operate ${apiId}` }), timeoutMs);
        if (typeof r.data === 'string' && r.data) {
          try { return JSON.parse(r.data) as SlamReply; } catch { /* fall through */ }
        }
        return r.code === 0 ? { succeed: true } : null;
      },
      switchService: async (name: string, on: boolean) => {
        const r = await this.awaitResponse(this.publishRequestLogged(RTC_TOPIC.ROBOT_STATE, 1001,
          JSON.stringify({ name, switch: on ? 1 : 0 }), { label: `service ${name} ${on ? 'on' : 'off'}` }), 8000);
        return r.code === 0;
      },
      subscribe: (t: string) => this.dataHandler?.subscribe(t),
      unsubscribe: (t: string) => this.dataHandler?.unsubscribe(t),
      joystick: (lx: number, ly: number, rx: number, ry: number) =>
        this.dataHandler?.publish(RTC_TOPIC.WIRELESS_CONTROLLER, { lx, ly, rx, ry }),
      onBack: () => this.goToHub(),
    });
    if (this.videoStream) this.g1SlamPage.setStream(this.videoStream);
  }

  private showBenbenScreen(): void {
    this.currentScreen = 'benben';
    this.root.innerHTML = '';
    this.root.className = 'app-root benben-screen';
    this.btStatusIcon?.setVisible(false); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(false);
    this.errorsBadgeFloating?.setVisible(true);

    this.benbenPage?.destroy();
    const sn = () => this.connectionConfig?.serialNumber || '';
    this.benbenPage = new BenbenPage(this.root, {
      sendPrompt: (text, timeoutMs) =>
        this.awaitResponse(this.publishRequestLogged(RTC_TOPIC.GPT, 1001, text, { label: 'gpt prompt' }), timeoutMs),
      switchChatGo: (on) => {
        this.publishRequestLogged(RTC_TOPIC.ROBOT_STATE, 1001, JSON.stringify({ name: 'chat_go', switch: on ? 1 : 0 }));
      },
      setVoiceWake: (on) => {
        this.publishRequestLogged(RTC_TOPIC.VUI, 1001, JSON.stringify({ enable: on ? 1 : 0 }));
      },
      stopRobot: async () => {
        const r = await this.awaitResponse(this.publishRequestLogged(RTC_TOPIC.SPORT_MOD, SPORT_CMD.StopMove), 5000);
        if (r.code !== 0) return false;
        await new Promise((res) => setTimeout(res, 300));
        const d = await this.awaitResponse(this.publishRequestLogged(RTC_TOPIC.SPORT_MOD, SPORT_CMD.Damp), 5000);
        return d.code === 0;
      },
      subscribeFeedback: (on) => {
        if (on) this.dataHandler?.subscribe(RTC_TOPIC.GPT_FEEDBACK);
        else this.dataHandler?.unsubscribe(RTC_TOPIC.GPT_FEEDBACK);
      },
      isConnected: () => !!this.dataHandler,
      serialNumber: sn,
      userId: () => cloudApi.user?.uid ?? '',
      wallet: async () => {
        if (!cloudApi.isLoggedIn || !sn()) return null;
        try {
          const w = await cloudApi.getDeviceWallet(sn()) as { balance?: number; giftBalance?: number } | null;
          return w ? { balance: Number(w.balance) || 0, giftBalance: Number(w.giftBalance) || 0 } : null;
        } catch { return null; }
      },
      reportUsage: async () => {
        if (!cloudApi.isLoggedIn || !sn()) return null;
        try { return await cloudApi.reportGptUsage(sn()); } catch { return null; }
      },
    }, () => this.goToHub(), { family: cloudApi.connectFamily });
  }

  /** rt/gptflowfeedback (std_msgs String): data = JSON {state, dtype, data, id, error_desc}. */
  private handleGptFeedback(data: unknown): void {
    if (!this.benbenPage) return;
    try {
      let d: any = data;
      if (typeof d === 'string') d = JSON.parse(d);
      if (d && typeof d === 'object' && typeof d.data === 'string' && d.state === undefined) d = JSON.parse(d.data);
      if (d && typeof d === 'object') this.benbenPage.onFeedback(d as GptFeedback);
    } catch { /* not JSON */ }
  }

  private showUnistoreScreen(): void {
    this.currentScreen = 'unistore';
    this.root.innerHTML = '';
    this.root.className = 'app-root unistore-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.closeUnistore();
    this.dataHandler?.subscribe(RTC_TOPIC.ACTION_STORE_EVENT);
    this.unistorePage = new UnistorePage(this.root, {
      request: (apiId, param, timeoutMs) => this.storeRequest(apiId, param, timeoutMs),
      serialNumber: () => this.connectionConfig?.serialNumber || '',
      modeMachine: () => this.g1ModeMachine,
    }, () => this.goToHub(), {
      // G1 reports its OTA version via get_software_version.sh (the
      // whole-package script answers on the quadrupeds only).
      firmware: this.robotState.softwareVersion || null,
    });
    if (!this.robotState.softwareVersion) this.runBashScript('get_software_version.sh');
  }

  /** Tear down the UniStore page: stop the event feed and fail any
   *  action_store request still waiting for an answer. */
  private closeUnistore(): void {
    if (this.unistorePage) this.dataHandler?.unsubscribe(RTC_TOPIC.ACTION_STORE_EVENT);
    this.unistorePage?.destroy();
    this.unistorePage = null;
    for (const [id, p] of this.storePending) {
      window.clearTimeout(p.timer);
      p.reject(new Error('closed'));
      this.storePending.delete(id);
    }
  }

  /** Send an action_store request (Explorer 2.3.0 SendReqToGo2Event with a
   *  DogApiId.STORE_* id) and resolve with the RobotAppResult JSON from the
   *  response's data string. */
  private storeRequest(apiId: number, param: Record<string, unknown>, timeoutMs = 15000): Promise<StoreRobotReply> {
    return new Promise((resolve, reject) => {
      const id = this.publishRequestLogged(RTC_TOPIC.ACTION_STORE, apiId, JSON.stringify(param), {
        label: `action_store ${apiId}`,
      });
      if (id === undefined) { reject(new Error('not connected')); return; }
      const timer = window.setTimeout(() => {
        this.storePending.delete(id);
        reject(new Error(`no answer from the robot's action_store service (api ${apiId})`));
      }, timeoutMs);
      this.storePending.set(id, { resolve, reject, timer });
    });
  }

  private handleStoreResponse(data: unknown): void {
    const d = data as { header?: { identity?: { id?: number }; status?: { code?: number } }; data?: unknown };
    const id = d?.header?.identity?.id;
    if (id === undefined) return;
    const p = this.storePending.get(id);
    if (!p) return;
    this.storePending.delete(id);
    window.clearTimeout(p.timer);
    const code = d.header?.status?.code ?? 0;
    if (code !== 0) {
      // e.g. -1 {"error":"connect: Connection refused …"} when the store
      // runtime (Docker agent) isn't up behind the native bridge.
      const body = parseStorePayload(d.data) as { error?: unknown; message?: unknown };
      const why = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
      p.reject(new Error(why ? `${why.split(' [')[0]} (code ${code})` : `action_store error code ${code}`));
      return;
    }
    p.resolve(parseStorePayload(d.data) as StoreRobotReply);
  }

  private showMappingScreen(): void {
    this.currentScreen = 'mapping';
    this.root.innerHTML = '';
    this.root.className = 'app-root mapping-screen';
    // The mapping page-header has its own inline BT + theme + battery cluster
    // (same shape as NavBar) — hide the body-mounted persistent icons so they
    // don't overlap.
    this.btStatusIcon?.setVisible(false); this.themeToggle?.setVisible(false);
    this.accountStatusIcon?.setVisible(false);
    this.errorsBadgeFloating?.setVisible(false);

    this.mappingPage = new MappingPage(
      this.root,
      () => this.goToHub(),
      (topic, data) => this.dataHandler?.publish(topic, data),
      (topic) => this.dataHandler?.subscribe(topic),
      (topic) => this.dataHandler?.unsubscribe(topic),
      (path, cb) => this.dataHandler?.requestFile(path, cb),
      (path, b64, onProgress) =>
        this.dataHandler
          ? this.dataHandler.pushFile(path, b64, 'uslam_final_pcd', 30 * 1024, onProgress)
          : Promise.reject(new Error('Data channel not ready')),
    );
    // Seed the battery widget with the last-known value so it's not blank
    // until the next LOW_STATE message arrives.
    if (this.robotState.batteryPercent > 0) {
      this.mappingPage.setBattery(this.robotState.batteryPercent);
    }
    // Seed network type so the header shows it on entry.
    if (this.connectionConfig?.mode) {
      this.mappingPage.setNetworkType(this.connectionConfig.mode);
    }
    // Seed motor temp from cached state.
    if (this.robotState.motorStates.length > 0) {
      const temps = this.robotState.motorStates.map((m) => m.temp).filter((t): t is number => Number.isFinite(t));
      if (temps.length > 0) this.mappingPage.setMotorTemp(Math.max(...temps));
    }
    // Forward BT status changes so the inline BT icon stays in sync.
    this.mappingPage.setBtStatus(this.btStatus);

    // Re-send VID enable on the data channel so the video track stays alive
    // when entering the mapping page (it's already on after connection
    // validation, but a duplicate is harmless and keeps the contract obvious).
    this.dataHandler?.publishTyped('', 'on', DATA_CHANNEL_TYPE.VID);

    // Attach the existing video stream to the page's PiP overlay.
    if (this.videoStream) {
      this.mappingPage.setStream(this.videoStream);
    }
  }

  private showAccountScreen(): void {
    this.currentScreen = 'account';
    this.root.innerHTML = '';
    this.root.className = 'app-root status-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);
    const back = this.accountFromLanding ? () => this.showLandingScreen() : () => this.goToHub();
    this.accountPage = new AccountPage(this.root, back);
  }

  private showBtScreen(): void {
    this.currentScreen = 'bt';
    this.root.innerHTML = '';
    this.root.className = 'app-root status-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);
    this.btPage?.destroy();
    const back = this.btFromLanding ? () => this.showLandingScreen() : () => this.goToHub();
    this.btPage = new BtPage(this.root, back);
  }

  /** Landing-screen Settings page — app-wide preferences (theme, console
   *  logging). Distinct from the hub's robot Settings page which controls
   *  on-robot state (volume, lidar, etc.). */
  private showAppSettingsScreen(): void {
    this.currentScreen = 'app-settings';
    this.root.innerHTML = '';
    this.root.className = 'app-root status-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);
    this.appSettingsPage?.destroy();
    this.appSettingsPage = new AppSettingsPage(this.root, () => this.showLandingScreen());
  }

  private goToHub(): void {
    // Clean up control UI resources without disconnecting
    this.stopJoystickLoop();
    this.setActiveInputSource(null);
    this.btPage?.destroy();
    this.btPage = null;
    this.stopBgNoise();
    this.pipCamera?.destroy();
    this.pipCamera = null;
    this.navBar = null;
    this.actionBar = null;
    this.settingsDrawer?.destroy();
    this.settingsDrawer = null;
    this.clearEstopToast();
    this.emergencyStopped = false;
    this.scene3d?.destroy();
    this.scene3d = null;
    this.stopTeachHeartbeat();
    this.teachingPage?.destroy();
    this.teachingPage = null;
    this.statusPage = null;
    this.servicesPage = null;
    this.settingsPage = null;
    this.errorsPage = null;
    this.closeUnistore();
    this.benbenPage?.destroy();
    this.benbenPage = null;
    this.g1SlamPage?.destroy();
    this.g1SlamPage = null;
    this.mappingPage?.destroy();
    this.mappingPage = null;
    this.accountPage?.destroy();
    this.accountPage = null;
    this.viewMode = 'three';
    this.showHubScreen();
  }

  private mountPipCamera(): void {
    if (!this.controlUi) return;
    this.pipCamera = new PipCamera(this.controlUi);
    if (this.videoStream) this.pipCamera.setStream(this.videoStream);
    this.pipCamera.setOnTap(() => this.toggleViewMode());
  }

  private async mountScene3D(robot: 'Go2' | 'As2'): Promise<void> {
    const { Scene3D: S3D } = await import('./scene/scene');
    const canvas = document.createElement('canvas');
    canvas.id = 'three-canvas';
    this.root.insertBefore(canvas, this.controlUi);
    this.scene3d = new S3D(canvas, robot);
    // Surface the APK's toastMsg_4 / _5 — a one-liner indicating the
    // view that was just entered. Reuses the estop-toast surface for
    // visual consistency.
    this.scene3d.onViewChange = (view) => {
      const label = view === 'follow' ? 'Robot view' : 'Holistic view';
      this.showSceneToast(`Switched to ${label}`);
    };
  }

  /**
   * As2 (built-in L2 at the front, facing forward): the control screen starts as camera only and
   * gets the 3D map (PIP, tap to swap) once the robot sends one.
   */
  private as2LidarMounting = false;
  /** Control screen on which the 3D view failed (no WebGL): not tried again there. */
  private as2LidarFailedOn: HTMLElement | null = null;
  private async showAs2Lidar(): Promise<void> {
    const ui = this.controlUi;
    if (this.as2LidarMounting || this.scene3d || this.currentScreen !== 'control' || this.as2LidarFailedOn === ui) return;
    this.as2LidarMounting = true;
    try {
      await this.mountScene3D('As2');
      if (this.controlUi !== ui || this.currentScreen !== 'control') {   // left while loading
        (this.scene3d as Scene3D | null)?.destroy(); this.scene3d = null;
        document.getElementById('three-canvas')?.remove();
        return;
      }
      this.mountPipCamera();
      this.setViewMode('video');
    } catch (err) {
      log.ui.warn('[as2] 3D view not available:', err);
      document.getElementById('three-canvas')?.remove();
      this.as2LidarFailedOn = ui;
    } finally {
      this.as2LidarMounting = false;
    }
  }

  private async init3DScene(): Promise<void> {
    // G1's Explorer webview ships no 3D model — the camera stream IS the
    // view. Skip Scene3D / Go2.glb load; mount the fullscreen video bg
    // immediately and lock viewMode to 'video' so the rest of the UI
    // (toggle, PIP) doesn't try to swap with a non-existent canvas.
    // H2 has no 3D model in the Explorer either; As2 adds the 3D map with the
    // first LiDAR data (showAs2Lidar).
    if (cloudApi.connectFamily !== 'Go2') {
      this.viewMode = 'video';
      this.videoBg = document.createElement('video');
      this.videoBg.id = 'video-bg';
      this.videoBg.className = 'video-bg-fullscreen';
      this.videoBg.autoplay = true;
      this.videoBg.playsInline = true;
      this.videoBg.muted = true;
      // Override the .video-bg-fullscreen CSS default of display:none —
      // Go2's setViewMode() does this in the swap path; for G1 we mount
      // the video element straight to visible.
      this.videoBg.style.display = 'block';
      this.root.insertBefore(this.videoBg, this.controlUi);
      this.noiseBgCanvas = document.createElement('canvas');
      this.noiseBgCanvas.id = 'noise-bg';
      this.noiseBgCanvas.className = 'noise-bg-fullscreen';
      this.root.insertBefore(this.noiseBgCanvas, this.controlUi);
      if (this.videoStream) {
        this.videoBg.srcObject = this.videoStream;
      } else {
        // Static-noise placeholder until the WebRTC video track lands.
        // The handler in onVideoTrack swaps the noise canvas off and the
        // video element on (it's already display:block) when stream arrives.
        this.noiseBgCanvas.style.display = 'block';
        this.startBgNoise();
      }
      return;
    }
    try {
      await this.mountScene3D('Go2');
    } catch (err) {
      log.ui.warn('[go2:ui] WebGL not available:', err);
      this.root.classList.add('no-webgl');
    }
  }

  private sceneToastEl: HTMLElement | null = null;
  private sceneToastTimer: ReturnType<typeof setTimeout> | null = null;
  /** Show a transient message inside the 3D view (view-mode change,
   *  in future maybe other passive events). Mirrors the estop toast
   *  surface but lives separately so the two don't fight. */
  private showSceneToast(text: string): void {
    if (this.sceneToastTimer) clearTimeout(this.sceneToastTimer);
    if (!this.sceneToastEl) {
      this.sceneToastEl = document.createElement('div');
      this.sceneToastEl.className = 'scene-toast';
      (this.controlUi ?? document.body).appendChild(this.sceneToastEl);
    }
    this.sceneToastEl.textContent = text;
    this.sceneToastEl.classList.add('show');
    this.sceneToastTimer = setTimeout(() => {
      this.sceneToastEl?.classList.remove('show');
    }, 1500);
  }

  // ── View Toggle: 'three' (3D full, camera PIP) or 'video' (camera full) ──

  private viewMode: 'three' | 'video' = 'three';
  private videoBg: HTMLVideoElement | null = null;
  private noiseBgCanvas: HTMLCanvasElement | null = null;
  private noiseBgAnimId = 0;

  private toggleViewMode(): void {
    this.setViewMode(this.viewMode === 'three' ? 'video' : 'three');
  }

  private setViewMode(mode: 'three' | 'video'): void {
    this.viewMode = mode;
    const threeCanvas = document.getElementById('three-canvas') as HTMLCanvasElement | null;
    if (!threeCanvas) return;

    if (!this.videoBg) {
      this.videoBg = document.createElement('video');
      this.videoBg.id = 'video-bg';
      this.videoBg.className = 'video-bg-fullscreen';
      this.videoBg.autoplay = true;
      this.videoBg.playsInline = true;
      this.videoBg.muted = true;
      this.root.insertBefore(this.videoBg, this.controlUi);
    }

    if (!this.noiseBgCanvas) {
      this.noiseBgCanvas = document.createElement('canvas');
      this.noiseBgCanvas.id = 'noise-bg';
      this.noiseBgCanvas.className = 'noise-bg-fullscreen';
      this.root.insertBefore(this.noiseBgCanvas, this.controlUi);
    }

    threeCanvas.style.display = 'none';
    this.videoBg.style.display = 'none';
    this.noiseBgCanvas.style.display = 'none';
    this.stopBgNoise();

    if (mode === 'three') {
      // Main: 3D voxel map, PIP: camera feed
      threeCanvas.style.display = 'block';
      this.videoBg.srcObject = null;
      this.pipCamera?.showCamera();
    } else {
      // Main: camera feed, PIP: 3D voxel map mirrored
      if (this.videoStream) {
        this.videoBg.srcObject = this.videoStream;
        this.videoBg.style.display = 'block';
      } else {
        this.noiseBgCanvas.style.display = 'block';
        this.startBgNoise();
      }
      this.pipCamera?.showVoxel(threeCanvas);
    }
  }

  private startBgNoise(): void {
    if (this.noiseBgAnimId || !this.noiseBgCanvas) return;
    const canvas = this.noiseBgCanvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = 320;
    canvas.height = 240;
    const draw = () => {
      const imageData = ctx.createImageData(canvas.width, canvas.height);
      const data = imageData.data;
      for (let i = 0; i < data.length; i += 4) {
        const v = Math.random() * 255;
        data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
      }
      ctx.putImageData(imageData, 0, 0);
      this.noiseBgAnimId = requestAnimationFrame(draw);
    };
    this.noiseBgAnimId = requestAnimationFrame(draw);
  }

  private stopBgNoise(): void {
    if (this.noiseBgAnimId) {
      cancelAnimationFrame(this.noiseBgAnimId);
      this.noiseBgAnimId = 0;
    }
  }

  // ── Joystick Publishing Loop ──

  /** State of the active gamepad or BT remote; null when the on-screen sticks are in use. */
  private externalInput(): { lx: number; ly: number; rx: number; ry: number; keys: number } | null {
    if (this.activeSourceId?.startsWith('gamepad:')) return this.gamepadManager?.currentState ?? null;
    if (!this.activeSourceId?.startsWith('bt:')) return null;
    // A remote that went silent (out of range, switched off) counts as released.
    const fresh = this.relayState && Date.now() - this.relayState.at < App.RELAY_STALE_MS;
    return fresh ? this.relayState : { lx: 0, ly: 0, rx: 0, ry: 0, keys: 0 };
  }

  private startJoystickLoop(): void {
    this.joystickTimer = setInterval(() => {
      const external = this.externalInput();
      if (external) {
        const { lx, ly, rx, ry, keys } = external;
        const inUse = lx !== 0 || ly !== 0 || rx !== 0 || ry !== 0 || keys !== 0;
        if (inUse) {
          this.joystickReleaseTicks = App.JOYSTICK_RELEASE_TICKS;
        } else if (this.joystickReleaseTicks <= 0) {
          return;
        } else {
          this.joystickReleaseTicks--;
        }
        if (this.isEmergencyStopped()) { this.notifyEstopBlocked(); this.joystickReleaseTicks = 0; return; }
        this.dataHandler?.publish(RTC_TOPIC.WIRELESS_CONTROLLER, { lx, ly, rx, ry, keys });
        return;
      }
      // Default: on-screen joysticks.
      const { lx, ly, rx, ry } = this.joystickState;
      const inUse = lx !== 0 || ly !== 0 || rx !== 0 || ry !== 0;
      if (inUse) {
        this.joystickReleaseTicks = App.JOYSTICK_RELEASE_TICKS;
      } else if (this.joystickReleaseTicks <= 0) {
        return;
      } else {
        this.joystickReleaseTicks--;
      }
      if (this.isEmergencyStopped()) { this.notifyEstopBlocked(); this.joystickReleaseTicks = 0; return; }
      this.dataHandler?.publish(RTC_TOPIC.WIRELESS_CONTROLLER, { lx, ly, rx, ry });
    }, 50);
  }

  private stopJoystickLoop(): void {
    if (this.joystickTimer) {
      clearInterval(this.joystickTimer);
      this.joystickTimer = null;
    }
  }

  // ── Input Source (BT relay or USB/HID gamepad) ──

  /** Build the picker source list from current BT + gamepad availability
   *  and push it to the navbar input-source icon. Each "kind" currently
   *  has at most one entry (backend constraint); when that grows the list
   *  just gets longer. */
  private refreshInputSources(): void {
    const sources: InputSource[] = [];
    if (this.btStatus.remoteConnected) {
      const label = this.btStatus.remoteName || this.btStatus.remoteAddress || 'BLE remote';
      sources.push({
        id: `bt:${this.btStatus.remoteAddress || 'unknown'}`,
        kind: 'bt',
        label,
      });
    }
    if (this.gamepadConnected) {
      sources.push({
        id: 'gamepad:0',
        kind: 'gamepad',
        label: this.gamepadName || 'USB / wireless gamepad',
      });
    }
    this.settingsState.inputSources = sources;
    this.settingsState.activeInputSourceId = this.activeSourceId;
    this.settingsPage?.setState({
      inputSources: sources,
      activeInputSourceId: this.activeSourceId,
    });
    this.settingsDrawer?.setState({
      inputSources: sources,
      activeInputSourceId: this.activeSourceId,
    });
  }

  /** Switch the active input source. Pass null to fall back to on-screen
   *  joysticks. Tears down the previous source's subscription / state. */
  private setActiveInputSource(id: string | null): void {
    if (id === this.activeSourceId) return;

    // Tear down the previous source.
    if (this.activeSourceId?.startsWith('bt:')) {
      this.relayUnsub?.();
      this.relayUnsub = null;
      this.relayState = null;
    }
    // (Gamepad has no per-activation subscription — just stops being read.)

    this.activeSourceId = id;

    if (id === null) {
      // Restore on-screen joysticks.
      if (this.leftJoystickWrap) this.leftJoystickWrap.style.visibility = '';
      if (this.rightJoystickWrap) this.rightJoystickWrap.style.visibility = '';
    } else {
      // Hide on-screen joysticks; zero their state to be safe.
      this.joystickState = { lx: 0, ly: 0, rx: 0, ry: 0 };
      if (this.leftJoystickWrap) this.leftJoystickWrap.style.visibility = 'hidden';
      if (this.rightJoystickWrap) this.rightJoystickWrap.style.visibility = 'hidden';

      if (id.startsWith('bt:')) {
        // startJoystickLoop publishes the latest packet.
        const order = ['R1','L1','Start','Select','R2','L2','F1','F2','A','B','X','Y','Up','Right','Down','Left'];
        this.relayUnsub = btBackend().subscribe('remote_state', ({ lx, ly, rx, ry, buttons }: { lx: number; ly: number; rx: number; ry: number; buttons: Record<string, boolean> }) => {
          const keys = order.reduce((bits, name, i) => (buttons[name] ? bits | (1 << i) : bits), 0);
          this.relayState = { lx, ly, rx, ry, keys, at: Date.now() };
        });
      }
      // Gamepad path: startJoystickLoop reads gamepadManager.currentState directly.
    }

    this.settingsState.activeInputSourceId = this.activeSourceId;
    this.settingsPage?.setState({ activeInputSourceId: this.activeSourceId });
    this.settingsDrawer?.setState({ activeInputSourceId: this.activeSourceId });
  }

  // ── Video & Topic Subscriptions ──

  private enableVideoAndSubscribe(): void {
    if (!this.dataHandler) return;

    this.dataHandler.publishTyped('', {
      req_type: 'disable_traffic_saving',
      instruction: 'on',
    }, DATA_CHANNEL_TYPE.RTC_INNER_REQ);

    this.dataHandler.publishTyped('', 'on', DATA_CHANNEL_TYPE.VID);
    this.dataHandler.publishTyped('', 'on', DATA_CHANNEL_TYPE.AUD);

    // Subscribe to data topics (matching APK's WebRTC bridge subscriptions).
    // Family-specific paths:
    //   * Go2: bms_state lives inside lowstate; single IMU on imu_state.
    //   * G1:  bms_state arrives on its own topic (rt/lf/bmsstate);
    //          dual IMU on rt/lf/lowstate_doubleimu (Body + Crotch);
    //          no LiDAR / SLAM topics — Explorer doesn't expose them.
    this.dataHandler.subscribe(RTC_TOPIC.LOW_STATE);
    this.dataHandler.subscribe(RTC_TOPIC.LF_SPORT_MOD_STATE);
    this.dataHandler.subscribe(RTC_TOPIC.MULTIPLE_STATE);
    this.dataHandler.subscribe(RTC_TOPIC.SELFTEST);
    this.dataHandler.subscribe(RTC_TOPIC.SERVICE_STATE);
    // Audiohub playback-state — keeps the audio player's play indicator in
    // sync. Go2 pushes full state on rt/audiohub/player/state; G1 only emits
    // a play_state signal on rt/audio_msg/filter. Subscribe to both.
    this.dataHandler.subscribe(RTC_TOPIC.AUDIOHUB_PLAY_STATE);
    this.dataHandler.subscribe(RTC_TOPIC.AUDIO_MSG_FILTER);
    if (isG1Family(cloudApi.connectFamily)) {
      this.dataHandler.subscribe(RTC_TOPIC.BMS_STATE);
      this.dataHandler.subscribe(RTC_TOPIC.SECONDARY_IMU);
      this.dataHandler.subscribe(RTC_TOPIC.G1_ARM_ACTION_STATE);
      // Body/chassis temperature for the status bar — G1 carries it on the
      // mainboard topic (temperature[0]), not in the IMU. Go2 reads it from
      // lowstate.temperature_ntc1, handled inline in handleLowState.
      this.dataHandler.subscribe(RTC_TOPIC.MAIN_BOARD_STATE);
    } else if (cloudApi.connectFamily === 'As2') {
      // As2 follows the Explorer's A2 path: battery + mainboard on their own
      // topics, plus the second pack on secondary_bmsstate. The LiDAR
      // (built-in L2; the driver also takes Mid-360 and JT128) is started by the robot itself: its
      // driver ignores rt/utlidar/switch and sends no robot_pose, the pose
      // comes with the sport mode state.
      this.dataHandler.subscribe(RTC_TOPIC.BMS_STATE);
      this.dataHandler.subscribe(RTC_TOPIC.SECONDARY_BMS_STATE);
      this.dataHandler.subscribe(RTC_TOPIC.MAIN_BOARD_STATE);
      this.dataHandler.subscribe(RTC_TOPIC.LIDAR_ARRAY);
      this.dataHandler.subscribe(RTC_TOPIC.LIDAR_STATE);
    } else {
      this.dataHandler.subscribe(RTC_TOPIC.ROBOT_ODOM);
      this.dataHandler.subscribe(RTC_TOPIC.LIDAR_ARRAY);
      this.dataHandler.subscribe(RTC_TOPIC.LIDAR_STATE);
      // Enable LiDAR (send 5 times for reliability, like APK).
      // G1 has a mid360 in the URDF but the Explorer webview never
      // toggles it on, so we skip the switch on humanoid families.
      for (let i = 0; i < 5; i++) {
        setTimeout(() => {
          this.dataHandler?.publish(RTC_TOPIC.LIDAR_SWITCH, 'ON');
        }, i * 100);
      }
    }

    this.dataHandler.onTopicData = (msg) => this.handleTopicMessage(msg);
    this.pollNetworkType();

    // APK init requests: firmware version, motion mode, gas sensor
    // (the G1 gesture set follows the software version once it arrives).
    setG1FirmwareVersion(undefined);
    this.g1ArmAction = { id: 0, holding: false };
    this.runBashScript('get_whole_packet_version.sh');
    // H2 has no motion_switcher service (answers 7006).
    if (cloudApi.connectFamily !== 'H2') {
      this.publishRequestLogged(RTC_TOPIC.MOTION_SWITCHER, 1001, undefined, { label: 'motion_switcher/get-mode' });
    }
    this.publishRequestLogged(RTC_TOPIC.GAS_SENSOR, 1002, undefined, { label: 'gas_sensor/get-state' });

    // Warm the audio-library cache so the player renders instantly when the
    // user opens Controls (the robot's first 1001 response is slow). Delayed
    // slightly so it doesn't compete with the initial state probes.
    setTimeout(() => { void this.publishAudioRequest(1001, '{}'); }, 1500);

    // G1 has dedicated hardware + software version scripts
    // (BaseRunner.GET_HARDWARE_VERSION, GET_SOFTWARE_VERSION) per
    // com/unitree/webrtc/data/BaseRunner.java in the decompiled apk.
    if (isExplorerFamily(cloudApi.connectFamily)) {
      this.runBashScript('get_hardware_version.sh');
      this.runBashScript('get_software_version.sh');
      this.runBashScript('get_ip_address.sh');
      // Machine/robot type (G1-only service). Mirrors G1dInfoViewModel:
      // api_id 1001, param {"version":""}; response has robot_type.
      this.publishRequestLogged(RTC_TOPIC.ROBOT_TYPE, 1001, JSON.stringify({ version: '' }), { label: 'robot_type/get' });
    }
  }

  /** id → script line, used to correlate bashrunner responses to the
   *  request that triggered them (multiple scripts share api_id 1001). */
  private bashrunnerPending: Map<number, string> = new Map();

  /** Submit a bashrunner script line. The wire body matches what the
   * Explorer apk emits at WebEventServiceImpl.java:128 — a single 'script'
   * field whose value is "<script.sh> <space-separated args>". Logs the
   * request and tracks the request id so the response handler can route
   * to the right RobotStatus field. */
  private runBashScript(scriptLine: string): number | undefined {
    const id = this.publishRequestLogged(
      RTC_TOPIC.BASHRUNNER, 1001,
      JSON.stringify({ script: scriptLine }),
      { label: `bashrunner: ${scriptLine}` },
    );
    if (id !== undefined) this.bashrunnerPending.set(id, scriptLine);
    return id;
  }

  /** Await a single request's response by id. Resolves true on code==0,
   *  false on any error code, a missing id, or a 20 s timeout. Used by the
   *  calibration flow to sequence steps. */
  private awaitRequest(id: number | undefined): Promise<boolean> {
    return this.awaitResponse(id).then((r) => r.code === 0);
  }

  /** Await a single request's response by id and hand back its status code
   *  and data. code is -1 for a missing id or a 20 s timeout. */
  private awaitResponse(id: number | undefined, timeoutMs = 20000): Promise<{ code: number; data?: unknown }> {
    if (id === undefined) return Promise.resolve({ code: -1 });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.reqAwaits.delete(id);
        resolve({ code: -1 });
      }, timeoutMs);
      this.reqAwaits.set(id, (code, data) => {
        clearTimeout(timer);
        resolve({ code, data });
      });
    });
  }

  /** Robot config_service request (rt/api/config: 1001 SET_CONFIG, 1002 GET_CONFIG),
   *  as the Go app's payload page sends it. */
  private configRequestAwait(apiId: number, param: Record<string, string>): Promise<{ code: number; data?: unknown }> {
    const id = this.publishRequestLogged(RTC_TOPIC.CONFIG, apiId, JSON.stringify(param),
      { label: `config/${apiId === 1001 ? 'set' : 'get'} ${param.name}` });
    return this.awaitResponse(id);
  }

  /** Fire a bashrunner script and resolve once the robot answers (code==0). */
  private runBashScriptAwait(scriptLine: string): Promise<boolean> {
    return this.awaitRequest(this.runBashScript(scriptLine));
  }

  /** Release the motors to zero torque (motion_switcher RELEASE_MOTION,
   *  api_id 1003) and await the ack. First step of every calibration flow. */
  private releaseMotionAwait(): Promise<boolean> {
    const id = this.publishRequestLogged(
      RTC_TOPIC.MOTION_SWITCHER, 1003, undefined, { label: 'calib/release-motion' },
    );
    return this.awaitRequest(id);
  }

  /** Wrap publishRequest in a collapsed devtools group so every API
   *  call (status / errors / services / controls / mapping pages, plus
   *  action-bar dispatch) renders as a single chevroned line with the
   *  structured request payload tucked inside. The matching response
   *  comes through logResponse() in handleTopicMessage. */
  private publishRequestLogged(
    topic: string,
    apiId: number,
    parameter?: string,
    options?: { priority?: boolean; label?: string; extra?: Record<string, unknown> },
  ): number | undefined {
    if (!this.dataHandler) return undefined;
    const niceLabel = options?.label ?? topic.replace(/^rt\/api\//, '').replace(/\/request$/, '');
    const paramStr = parameter && parameter !== '{}' ? ` param=${parameter}` : '';
    log.ui.group(`[req]  → ${niceLabel} api_id=${apiId}${paramStr}`);
    const reqId = this.dataHandler.publishRequest(topic, apiId, parameter, { priority: options?.priority });
    log.ui.info('request:', {
      topic,
      apiId,
      parameter: parameter ?? '{}',
      priority: options?.priority ?? false,
      requestId: reqId,
      ...options?.extra,
    });
    log.ui.groupEnd();
    return reqId;
  }

  /** Central response logger — called for every rt/api/*\/response from
   *  handleTopicMessage. Each response becomes a collapsed group with
   *  the full header / data payload inside. Errors (header.status.code
   *  != 0) also emit a warn line outside the group so they're visible
   *  without expansion. */
  private logResponse(topic: string, data: unknown): void {
    const d = data as { header?: { identity?: { id?: number; api_id?: number }; status?: { code?: number } }; data?: unknown };
    const code = d?.header?.status?.code;
    const apiId = d?.header?.identity?.api_id;
    const respId = d?.header?.identity?.id;
    // Resolve any step awaiting this request id (calibration sequencer).
    if (respId !== undefined && this.reqAwaits.has(respId)) {
      const resolve = this.reqAwaits.get(respId)!;
      this.reqAwaits.delete(respId);
      resolve(code ?? -1, d?.data);
    }
    const niceLabel = topic.replace(/^rt\/api\//, '').replace(/\/response$/, '');
    const status = code === 0 ? 'OK ' : 'ERR';
    // Short data preview in the header; full payload is inside the group.
    let preview = '';
    if (d?.data !== undefined) {
      const s = typeof d.data === 'string' ? d.data : JSON.stringify(d.data);
      preview = ` data=${s.length > 60 ? s.slice(0, 60) + '…' : s}`;
    }
    log.ui.group(`[resp] ${status} ← ${niceLabel} api_id=${apiId} code=${code}${preview}`);
    log.ui.info('response:', {
      topic,
      apiId,
      code,
      requestId: respId,
      data: d?.data,
      header: d?.header,
    });
    log.ui.groupEnd();
    if (code !== 0 && code !== undefined) {
      log.ui.warn(`[${niceLabel}] api error: api_id=${apiId} code=${code}${R1_FSM_ERRORS[code] ? ` (${R1_FSM_ERRORS[code]})` : ''}`);
      if (R1_FSM_ERRORS[code] && cloudApi.connectFamily === 'R1' && apiId === G1_STATE_API_ID) {
        this.notifyBlocked(`Robot refused the mode change: ${R1_FSM_ERRORS[code]}`);
      }
      // Go2: with a payload over 1 kg configured, the AI module never registers
      // the flip / acrobatic commands, so they come back 3203 (not registered).
      if (cloudApi.connectFamily === 'Go2' && code === 3203 && niceLabel === 'sport'
          && apiId !== undefined && GO2_PAYLOAD_GATED_APIS.has(apiId)) {
        this.notifyBlocked(
          "The robot didn't accept this move. Flips and acrobatic moves are turned off while a " +
          'payload over 1 kg is set (Calibration → Payload Configuration).', 5000);
      }
    }
  }

  /** Lock (true) or unlock (false) the G1 waist motor. Fires
   *  BaseRunner.G1_SETUP_MACHINE_TYPE with arg "6"=lock / "5"=unlock,
   *  per BaseInfoViewModel.kt:570. */
  private sendWaistLock(lock: boolean): void {
    this.settingsState.waistLocked = lock;
    this.runBashScript(`demarcate_setup_machine_type.sh ${lock ? 6 : 5}`);
  }

  private pollNetworkType(): void {
    if (!this.dataHandler) return;
    const uuid = (Date.now() % 2 ** 31 + Math.floor(Math.random() * 1000)).toString();
    this.dataHandler.publishTyped('', {
      req_type: 'public_network_status',
      uuid,
    }, DATA_CHANNEL_TYPE.RTC_INNER_REQ);
  }

  private topicLogCount = 0;

  private handleTopicMessage(msg: DataChannelMessage): void {

    if (msg.type === DATA_CHANNEL_TYPE.RTC_INNER_REQ) {
      const info = msg.info as { status?: string } | undefined;
      if (info?.status) this.handleNetworkStatus(info.status);
      return;
    }

    if (msg.type === DATA_CHANNEL_TYPE.RESPONSE) {
      // Centralised response logger — every rt/api/*\/response gets a
      // collapsed group with the full header + data payload inside.
      // Common G1 error codes: 7303 = wrong service, 3203 = api not
      // implemented, 7404 = FSM_UNAVAILABLE, 7403 = private endpoint.
      if (msg.topic) this.logResponse(msg.topic, msg.data);

      if (msg.topic === 'rt/api/audiohub/response') { this.handleAudiohubResponse(msg.data); return; }
      if (msg.topic === 'rt/api/vui/response') { this.handleVuiResponse(msg.data); return; }
      if (msg.topic === 'rt/api/voice/response') { this.handleVoiceResponse(msg.data); return; }
      if (msg.topic === 'rt/api/obstacles_avoid/response') { this.handleObstacleResponse(msg.data); return; }
      if (msg.topic === 'rt/api/rm_con/response') { this.handlePermissionNetResponse(msg.data); return; }
      if (msg.topic === 'rt/api/bashrunner/response') { this.handleBashrunnerResponse(msg.data); return; }
      if (msg.topic === 'rt/api/motion_switcher/response') { this.handleMotionSwitcherResponse(msg.data); return; }
      if (msg.topic === 'rt/api/robot_state/response') { this.handleRobotStateResponse(msg.data); return; }
      if (msg.topic === 'rt/api/robot_type_service/response') { this.handleRobotTypeResponse(msg.data); return; }
      if (msg.topic === 'rt/api/arm/response') { this.handleArmResponse(msg.data); return; }
      if (msg.topic === 'rt/api/action_store/response') { this.handleStoreResponse(msg.data); return; }
      // sport/loco responses are otherwise only logged (logResponse above),
      // but mcf needs the success ack to seed go2McfLast (the app's sQ).
      if (
        msg.topic === 'rt/api/sport/response' ||
        msg.topic === 'rt/api/loco/response'
      ) { this.handleSportResponse(msg.data); return; }
    }

    if (!msg.topic || !msg.data) return;

    if (this.g1SlamPage && (G1_SLAM_SUB_TOPICS as readonly string[]).includes(msg.topic)) {
      this.g1SlamPage.handleTopic(msg.topic, msg.data);
      return;
    }

    switch (msg.topic) {
      case RTC_TOPIC.GPT_FEEDBACK:
        this.handleGptFeedback(msg.data);
        break;
      case RTC_TOPIC.ACTION_STORE_EVENT:
        this.unistorePage?.onRobotEvent(parseStorePayload(msg.data) as StoreRobotEvent);
        break;
      case RTC_TOPIC.AUDIOHUB_PLAY_STATE:
        this.handleAudioPlayState(msg.data);
        break;
      case RTC_TOPIC.AUDIO_MSG_FILTER:
        this.handleAudioMsgFilter(msg.data);
        break;
      case RTC_TOPIC.LOW_STATE:
        this.handleLowState(msg.data);
        break;
      case RTC_TOPIC.BMS_STATE:
        // G1 publishes battery on its own topic; payload is the bms_state
        // struct directly (not wrapped under d.bms_state like in lowstate).
        this.handleLowState({ bms_state: msg.data });
        break;
      case RTC_TOPIC.SECONDARY_BMS_STATE:
        this.handleSecondaryBms(msg.data);
        break;
      case RTC_TOPIC.SECONDARY_IMU:
        this.handleSecondaryImu(msg.data);
        break;
      case RTC_TOPIC.MAIN_BOARD_STATE:
        this.handleMainBoardState(msg.data);
        break;
      case RTC_TOPIC.G1_ARM_ACTION_STATE:
        this.handleArmActionState(msg.data);
        break;
      case RTC_TOPIC.ROBOT_ODOM:
        this.handleRobotOdom(msg.data);
        break;
      case RTC_TOPIC.LF_SPORT_MOD_STATE:
        this.handleSportModeState(msg.data);
        break;
      case RTC_TOPIC.LIDAR_ARRAY:
        this.handleLidarData(msg.data);
        break;
      case RTC_TOPIC.MULTIPLE_STATE:
        this.handleMultipleState(msg.data);
        break;
      case RTC_TOPIC.LIDAR_STATE:
        this.handleLidarState(msg.data);
        break;
      case RTC_TOPIC.SELFTEST:
        this.handleSelfTest(msg.data);
        break;
      case RTC_TOPIC.SERVICE_STATE:
        this.handleServiceState(msg.data);
        break;
      case RTC_TOPIC.USLAM_SERVER_LOG:
      case RTC_TOPIC.USLAM_CLOUD_WORLD:
      case RTC_TOPIC.USLAM_ODOM:
      case RTC_TOPIC.USLAM_CLOUD_MAP:
      case RTC_TOPIC.USLAM_LOC_ODOM:
      case RTC_TOPIC.USLAM_LOC_CLOUD:
      case RTC_TOPIC.USLAM_NAV_PATH:
      case RTC_TOPIC.USLAM_GRID_MAP:
        if (this.currentScreen === 'mapping' && this.mappingPage) {
          this.mappingPage.handleTopicMessage(msg.topic!, msg.data);
        }
        break;
    }
  }

  private handleLowState(data: unknown): void {
    const d = data as {
      motor_state?: Array<{
        q: number; dq: number; tau_est: number;
        // Go2 ships temperature as a scalar, G1 as [casing, winding].
        temperature: number | number[];
        lost: number;
        reserve?: number[];
        motorstate?: number;
      }>;
      bms_state?: { soc?: number; current?: number; voltage?: number; cycle?: number; temps?: number[] };
      foot_force?: number[];
      imu_state?: { temperature?: number; rpy?: number[] };
      // Go2 lowstate root carries the pack voltage (V) and a body NTC (°C);
      // G1 doesn't ship these — they're read defensively below.
      power_v?: number;
      temperature_ntc1?: number;
      mode_machine?: number;
    };

    // G1 body variant: some gestures / Dance are greyed on 23-DoF / 27-DoF.
    if (cloudApi.connectFamily === 'G1' && typeof d.mode_machine === 'number') {
      this.g1ModeMachine = d.mode_machine;
      this.actionBar?.setG1Machine(d.mode_machine);
    }
    if (cloudApi.connectFamily === 'R1') {
      if (typeof d.mode_machine === 'number') this.r1ModeMachine = d.mode_machine;
    }
    if ((cloudApi.connectFamily === 'R1' || cloudApi.connectFamily === 'G1' || cloudApi.connectFamily === 'As2'
      || cloudApi.connectFamily === 'H2') && d.imu_state?.rpy) {
      this.r1LowImu = { rpy: d.imu_state.rpy, temp: d.imu_state.temperature };
    }


    if (d.motor_state) {
      if (this.scene3d) this.scene3d.robotModel.updateMotorState(d.motor_state);
      if (this.mappingPage) this.mappingPage.updateMotorState(d.motor_state);
      if (this.g1SlamPage) this.g1SlamPage.updateMotorState(d.motor_state);
      // Go2 lowstate carries 12 real motors followed by zeros; G1 has up to
      // 29 (12 legs + 3 waist + 14 arms). Slice family-aware so the status
      // page sees the full motor set on G1 but stays trim on Go2.
      // H2 has 31 joints (+ head pitch / yaw) in its 35-slot array; As2 12.
      const fam = cloudApi.connectFamily;
      const motorLimit = fam === 'H2' ? 31 : isG1Family(fam) ? 29 : 12;
      this.robotState.motorStates = d.motor_state.slice(0, motorLimit).map((m) => {
        // G1's per-motor temperature is an array [casing, winding]; Go2's is
        // a scalar. The summary bar only ever needs one number — pick the
        // hotter of the two on G1 so 'Max Motor Temp' stays meaningful.
        // Filter to finite numbers before Math.max — a dropped frame can
        // surface as NaN/undefined and pollute the navbar.
        const tempArr = Array.isArray(m.temperature) ? m.temperature : undefined;
        // 'Max Motor Temp' in the status bar mirrors the official webview:
        // G1 uses the winding temperature (temperature[1]), Go2 the scalar —
        // both signed-byte corrected. Fall back to casing[0] if winding is
        // absent on a dropped frame. (index-CtgArt9k.js: G1 p()=temperature[1],
        // Go2 f()=temperature, both via m(x)=x>127?x-256:x.)
        let tempScalar = 0;
        if (tempArr) {
          const winding = Number.isFinite(tempArr[1]) ? tempArr[1]
                        : (Number.isFinite(tempArr[0]) ? tempArr[0] : undefined);
          if (winding !== undefined) tempScalar = signByte(winding);
        } else if (Number.isFinite(m.temperature as number)) {
          tempScalar = signByte(m.temperature as number);
        }
        return {
          q: m.q ?? 0,
          dq: m.dq ?? 0,
          tau: m.tau_est ?? 0,
          temp: tempScalar,
          lost: m.lost ?? 0,
          temperature: tempArr,
          reserve: Array.isArray(m.reserve) ? m.reserve : undefined,
          motorstate: typeof m.motorstate === 'number' ? m.motorstate : undefined,
        };
      });
      // Update nav bar max motor temp. Math.max(...[]) is -Infinity and
      // Math.max(...[NaN, ...]) is NaN, so filter to finite numbers and
      // fall back to 0 if nothing remains. Without this the navbar
      // chip can read 'NaN°C' on a fresh G1 connection where motor
      // temperatures arrive on the next frame after the array shape
      // is already established.
      const temps = this.robotState.motorStates.map((m) => m.temp).filter((t): t is number => Number.isFinite(t));
      const maxTemp = temps.length > 0 ? Math.max(...temps) : 0;
      this.navBar?.setMotorTemp(maxTemp);
      this.mappingPage?.setMotorTemp(maxTemp);
    }

    if (d.bms_state) {
      const bms = d.bms_state as Record<string, unknown>;
      if (typeof bms.soc === 'number') {
        this.robotState.batteryPercent = bms.soc;
        this.navBar?.setBattery(bms.soc);
        this.mappingPage?.setBattery(bms.soc);
      }
      if (typeof bms.current === 'number') this.robotState.batteryCurrent = bms.current;
      if (typeof bms.cycle === 'number') this.robotState.batteryCycles = bms.cycle;

      // Voltage + temperatures shape diverges per family — see comments
      // below for the verified payload shapes.
      if (isExplorerFamily(cloudApi.connectFamily)) {
        // G1 rt/lf/bmsstate (verified live capture; As2 and H2 publish the
        // same shape):
        //   bmsvoltage: [pack_mV, bat_mV, _]   ← pack scalar at [0], bat at [1]
        //   cell_vol:   [c0_mV, c1_mV, …]      ← per-cell, padded to 40
        //   temperature:[MOS, _, BAT1, RES, …] ← per BatteryDataViewmodel.kt
        // Some firmwares may also surface scalar pack_voltage/bat_voltage —
        // accept either shape so a future rename doesn't break us.
        const bmsv = Array.isArray(bms.bmsvoltage) ? bms.bmsvoltage as unknown[] : [];
        const pack = typeof bms.pack_voltage === 'number' ? bms.pack_voltage
                   : (typeof bmsv[0] === 'number' ? bmsv[0] as number : undefined);
        const bat  = typeof bms.bat_voltage  === 'number' ? bms.bat_voltage
                   : (typeof bmsv[1] === 'number' ? bmsv[1] as number : undefined);
        if (pack !== undefined) {
          this.robotState.batteryPackVoltage = pack;
          this.robotState.batteryVoltage = pack;
        }
        if (bat !== undefined) this.robotState.batteryBatVoltage = bat;
        const tempsArr = Array.isArray(bms.temperature) ? bms.temperature
                       : Array.isArray(bms.temps)       ? bms.temps
                       : null;
        if (tempsArr) {
          const numericTemps = (tempsArr as unknown[]).filter((t): t is number => typeof t === 'number');
          this.robotState.batteryTemps = numericTemps;
          if (numericTemps.length > 0) this.robotState.batteryTemp = numericTemps[0];
        }
      } else {
        // Go2 verified live capture: bms_state has no voltage field at
        // all. The pack voltage rides at the lowstate root as `power_v`
        // (in *volts*, not mV — convert so the status page's /1000
        // formatter still works). Battery temps come from `bq_ntc`
        // (BQ fuel-gauge NTCs) and `mcu_ntc` (MCU NTCs).
        if (typeof d.power_v === 'number') {
          this.robotState.batteryVoltage = d.power_v * 1000;
        }
        const bq  = Array.isArray(bms.bq_ntc)  ? (bms.bq_ntc  as unknown[]).filter((t): t is number => typeof t === 'number') : [];
        const mcu = Array.isArray(bms.mcu_ntc) ? (bms.mcu_ntc as unknown[]).filter((t): t is number => typeof t === 'number') : [];
        const all = [...bq, ...mcu];
        if (all.length > 0) this.robotState.batteryTemp = Math.max(...all);
      }
    }

    if (d.foot_force) this.robotState.footForce = d.foot_force;
    if (d.imu_state?.temperature !== undefined) {
      // IMU temperature is its own metric (Status page "IMU Temperature" row),
      // distinct from the chassis/body temperature the status bar shows. Keep
      // it for the Status page but don't feed it to the body-temp readout.
      this.robotState.imuTemp = d.imu_state.temperature;
    }
    // Body/chassis temperature for the status bar. The official webview reads
    // it from lowstate.temperature_ntc1 on Go2 (signed byte); on G1 it arrives
    // on the mainboard topic instead — see handleMainBoardState.
    if (!isExplorerFamily(cloudApi.connectFamily) && typeof d.temperature_ntc1 === 'number') {
      this.navBar?.setBodyTemp(signByte(d.temperature_ntc1));
    }
    // On G1 the lowstate's imu_state IS the torso ("Body") IMU. The
    // Status panel's Body IMU section reads from robotState.bodyImu, so
    // mirror the rpy+temp here. (On Go2 we don't expose a separate Body
    // section, so populating this is harmless.)
    if (isG1Family(cloudApi.connectFamily) && d.imu_state) {
      const im = d.imu_state as { rpy?: number[]; temperature?: number };
      const rpy = (im.rpy && im.rpy.length >= 3 ? im.rpy : [0, 0, 0]).slice(0, 3) as [number, number, number];
      this.robotState.bodyImu = { rpy, temp: typeof im.temperature === 'number' ? im.temperature : 0 };
    }

    // Update status page if visible
    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  // As2's second battery pack (rt/lf/secondary_bmsstate) — same payload as
  // rt/lf/bmsstate. The Explorer shows both packs and warns on the lower soc.
  private handleSecondaryBms(data: unknown): void {
    const b = data as { soc?: number; current?: number; cycle?: number; bmsvoltage?: number[]; temperature?: number[] };
    if (typeof b.soc !== 'number') return;
    this.robotState.battery2 = {
      percent: b.soc,
      current: typeof b.current === 'number' ? b.current : 0,
      voltage: Array.isArray(b.bmsvoltage) && typeof b.bmsvoltage[0] === 'number' ? b.bmsvoltage[0] : 0,
      cycles: typeof b.cycle === 'number' ? b.cycle : 0,
      temp: Array.isArray(b.temperature) && typeof b.temperature[0] === 'number' ? b.temperature[0] : 0,
    };
    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  // G1's pelvis ("Crotch") IMU rides on rt/lf/secondary_imu as a flat
  // G1ImuState payload (rpy + temperature, etc.). The torso ("Body")
  // IMU is whatever already lives in lowstate.imu_state — populated by
  // handleLowState. See BaseInfoViewModel.kt:195 in the decompiled apk.
  private handleSecondaryImu(data: unknown): void {
    const i = data as { rpy?: number[]; temperature?: number };
    const rpy = (i.rpy && i.rpy.length >= 3 ? i.rpy : [0, 0, 0]).slice(0, 3) as [number, number, number];
    this.robotState.crotchImu = { rpy, temp: typeof i.temperature === 'number' ? i.temperature : 0 };
    if (cloudApi.connectFamily === 'R1' || cloudApi.connectFamily === 'G1' || cloudApi.connectFamily === 'H2') {
      this.r1SecondaryImu = { rpy, temp: i.temperature };
    }
    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  // G1/R1/H1 mainboard state (rt/lf/mainboardstate). The official webview's
  // status-bar body temperature is temperature[0] from this topic (signed
  // byte), NOT the IMU temperature. Go2 has no mainboard topic — it uses
  // lowstate.temperature_ntc1 instead (handled in handleLowState).
  private handleMainBoardState(data: unknown): void {
    const d = data as { temperature?: number[] };
    const t = Array.isArray(d.temperature) ? d.temperature[0] : undefined;
    if (typeof t === 'number' && Number.isFinite(t)) {
      this.navBar?.setBodyTemp(signByte(t));
    }
  }

  private handleRobotOdom(data: unknown): void {
    if (!this.scene3d) return;
    const d = data as { pose?: { pose?: { position?: { x: number; y: number; z: number }; orientation?: { x: number; y: number; z: number; w: number } } } };
    const pose = d.pose?.pose;
    if (pose?.position && pose?.orientation) {
      this.scene3d.robotModel.updateOdom(pose.position, pose.orientation);
    }
  }

  private handleSportModeState(data: unknown): void {
    const d = data as {
      position?: number[];
      velocity?: number[];
      imu_state?: { quaternion?: number[] };
      mode?: number;
      fsm_id?: number;
      fsm_mode?: number;
      gait_type?: number;
      error_code?: number;
      foot_force?: number[];
    };

    // G1 publishes the current locomotion state in `fsm_id` rather than
    // `mode`. Without this fallback the OperaBar would never learn the
    // robot's current state on connect — the user already in Walk2
    // would still see all gestures greyed.
    const currentMode = d.mode ?? d.fsm_id;

    if (d.position) this.robotState.position = d.position;
    if (d.velocity) this.robotState.velocity = d.velocity;
    if (currentMode !== undefined) this.robotState.mode = currentMode;
    // As2 carries foot force on sportmodestate rather than lowstate.
    if (cloudApi.connectFamily === 'As2' && Array.isArray(d.foot_force)) this.robotState.footForce = d.foot_force;
    if (d.gait_type !== undefined) this.robotState.gaitType = d.gait_type;

    // G1 / R1: feed sportState into the action bar so it can grey out
    // transitions the FSM would reject (Zero Torque / Preparation /
    // Squat-Up / Lie Up need current state = Damp). R1 shares the channel
    // but has its own mode enum (Run on 811, mode 3 = ZeroTorque).
    // H2: highlight / grey-out work on the raw fsm_id (plus fsm_mode, which
    // is 1 while a dance, get-up or handshake runs).
    if (cloudApi.connectFamily === 'H2') {
      if (d.fsm_id !== undefined) this.actionBar?.setH2State(d.fsm_id, d.fsm_mode);
    } else if (isG1Family(cloudApi.connectFamily) && currentMode !== undefined) {
      const toState = cloudApi.connectFamily === 'R1' ? r1ModeToState : g1ModeToState;
      this.actionBar?.setG1State(toState(currentMode));
    }
    // As2: its own `mode` table (the Explorer's Br map).
    if (cloudApi.connectFamily === 'As2') {
      this.actionBar?.setGo2State(as2DecodeState(d.mode));
    }
    // Go2: highlight the action-bar row matching the robot's live sport state
    // (the blue current-mode indicator). Decoded straight from
    // LF_SPORT_MOD_STATE — relies on the robot, no optimistic guessing. The
    // motion_switcher name selects the mechanism: "mcf" reports the mode in
    // error_code; the other modes report it in the small `mode` enum.
    if (cloudApi.connectFamily === 'Go2') {
      this.actionBar?.setGo2State(go2DecodeState(
        { mode: d.mode, gait_type: d.gait_type, error_code: d.error_code },
        this.robotState.motionMode,
      ));
    }

    if (this.scene3d && d.position && d.imu_state?.quaternion) {
      const [px, py, pz] = d.position;
      const [qw, qx, qy, qz] = d.imu_state.quaternion;
      this.scene3d.robotModel.updateOdom(
        { x: px, y: py, z: pz },
        { x: qx, y: qy, z: qz, w: qw },
      );
    }

    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  private handleLidarData(data: unknown): void {
    if (!this.settingsState.lidarOn) return;
    if (cloudApi.connectFamily === 'As2' && !this.scene3d) void this.showAs2Lidar();
    if (!this.scene3d) return;
    this.scene3d.voxelMap.processCompressed(data);
  }

  private handleVuiResponse(data: unknown): void {
    const d = data as {
      header?: { identity?: { api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    const apiId = d.header?.identity?.api_id;
    const code = d.header?.status?.code;
    if (code !== 0 || typeof d.data !== 'string') return;
    try {
      const parsed = JSON.parse(d.data) as { volume?: number; brightness?: number };
      if (apiId === 1004 && parsed.volume !== undefined) {
        this.settingsState.volume = parsed.volume;
        this.settingsPage?.setState({ volume: parsed.volume });
        this.settingsDrawer?.setState({ volume: parsed.volume });
      } else if (apiId === 1006 && parsed.brightness !== undefined) {
        this.settingsState.brightness = parsed.brightness;
        this.settingsPage?.setState({ brightness: parsed.brightness });
        this.settingsDrawer?.setState({ brightness: parsed.brightness });
      }
    } catch { /* malformed */ }
  }

  /** G1 voice-service response. The G1 speaker volume lives here (GET api_id
   *  1005) on a 0-100 scale; normalise to our 0-10 slider (÷10). */
  private handleVoiceResponse(data: unknown): void {
    const d = data as {
      header?: { identity?: { api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    if (d.header?.status?.code !== 0 || typeof d.data !== 'string') return;
    if (d.header?.identity?.api_id !== 1005) return;
    try {
      const parsed = JSON.parse(d.data) as { volume?: number };
      if (parsed.volume === undefined) return;
      const level = Math.round(parsed.volume / 10); // 0-100 → 0-10
      this.settingsState.volume = level;
      this.settingsPage?.setState({ volume: level });
      this.settingsDrawer?.setState({ volume: level });
    } catch { /* malformed */ }
  }

  /** Cloud / internet-remote permission echo (rm_con topic).
   *  GET (api_id 1001) and SET (api_id 1002) both return
   *  `{ enable_status: 1|2 }` — 2 means enabled. From NetPermissionModel.kt. */
  private handlePermissionNetResponse(data: unknown): void {
    const d = data as {
      header?: { status?: { code?: number } };
      data?: string;
    };
    if (d.header?.status?.code !== 0 || typeof d.data !== 'string') return;
    try {
      const parsed = JSON.parse(d.data) as { enable_status?: number };
      if (parsed.enable_status === undefined) return;
      const on = parsed.enable_status === 2;
      this.settingsState.internetRemoteOn = on;
      this.settingsPage?.setState({ internetRemoteOn: on });
      this.settingsDrawer?.setState({ internetRemoteOn: on });
    } catch { /* malformed */ }
  }

  private handleObstacleResponse(data: unknown): void {
    const d = data as {
      header?: { identity?: { api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    if (d.header?.identity?.api_id === 1002 && d.header?.status?.code === 0 && typeof d.data === 'string') {
      try {
        const parsed = JSON.parse(d.data) as { enable?: boolean };
        if (parsed.enable !== undefined) {
          this.settingsState.radarOn = parsed.enable;
          this.settingsPage?.setState({ radarOn: parsed.enable });
          this.settingsDrawer?.setState({ radarOn: parsed.enable });
        }
      } catch { /* malformed */ }
    }
  }

  private handleNetworkStatus(status: string): void {
    let type: string;
    if (status === 'NetworkStatus.ON_4G_CONNECTED') {
      type = '4G';
    } else if (status === 'NetworkStatus.ON_WIFI_CONNECTED') {
      // Use actual connection mode — WiFi could be STA-L or STA-T
      type = this.connectionConfig?.mode || 'STA-L';
    } else if (status === 'Undefined' || status === 'NetworkStatus.DISCONNECTED') {
      setTimeout(() => this.pollNetworkType(), 500);
      return;
    } else {
      type = status;
    }
    this.robotState.networkType = type;
    this.navBar?.setNetworkType(type);
    this.mappingPage?.setNetworkType(type);
  }

  private handleMultipleState(_data: unknown): void {
    // Reserved
  }

  private handleLidarState(data: unknown): void {
    // rt/utlidar/lidar_state provides lidar health/status info
    const d = data as Record<string, unknown>;
    this.robotState.lidarState = JSON.stringify(d);
    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  private handleSelfTest(data: unknown): void {
    const d = data as Record<string, unknown>;
    const result = JSON.stringify(d);
    if (!this.robotState.selfTestResults.includes(result)) {
      this.robotState.selfTestResults.push(result);
    }
    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  private handleBashrunnerResponse(data: unknown): void {
    const d = data as {
      header?: { identity?: { id?: number; api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    const code = d.header?.status?.code;
    const id = d.header?.identity?.id;
    const scriptLine = id !== undefined ? this.bashrunnerPending.get(id) : undefined;
    if (id !== undefined) this.bashrunnerPending.delete(id);
    const scriptName = scriptLine ? scriptLine.split(' ')[0] : '?';

    if (code !== 0 || typeof d.data !== 'string') {
      if (scriptLine) log.ui.warn(`[bashrunner] ${scriptName} failed (code=${code})`);
      // Optimistic SettingsPage toggles need to be reverted on failure —
      // re-fire get_rfpower.sh to put the UI back in sync with the dog.
      if (
        scriptName === 'demarcate_turnon_clicker.sh' ||
        scriptName === 'demarcate_turnoff_clicker.sh' ||
        scriptName === 'set_remote_id.sh'
      ) {
        this.runBashScript('get_rfpower.sh');
      }
      return;
    }

    let info: unknown;
    let result: string | undefined;
    try {
      const parsed = JSON.parse(d.data) as { result?: string; info?: unknown; type?: string };
      info = parsed.info;
      result = parsed.result;
    } catch {
      info = d.data;
    }

    // Route by script. The robot replies with `info` shaped per script:
    //   * get_ip_address.sh        -> { wlan0: "...", wlan1: "..." }
    //   * get_hardware_version.sh  -> "10"   (formatted as "2.<n/10>.<n%10>")
    //   * get_software_version.sh  -> "1.4.6"
    //   * get_whole_packet_version.sh -> firmware string
    //
    // Go2 firmware doesn't reliably echo the request `id` back, so script
    // correlation can fail and `scriptName` ends up as '?'. In that case
    // — and on the explicit whole_packet_version path — populate
    // firmwareVersion. This matches main's universal "any bashrunner
    // success → firmware version" behaviour and restores Go2.
    switch (scriptName) {
      case 'get_ip_address.sh': {
        if (info && typeof info === 'object') {
          const ips = info as { wlan0?: string; wlan1?: string; eth0?: string };
          const ip = ips.wlan0 || ips.wlan1 || ips.eth0 || '';
          if (ip) this.robotState.ipAddress = ip;
        }
        break;
      }
      case 'get_hardware_version.sh': {
        // G1 BaseInfoViewModel/G1dInfoViewModel format the version as
        // (info/10) + "." + (info%10) — e.g. info=10 -> "1.0", info=12 -> "1.2".
        // (Our earlier "2.x.x" form added a spurious leading "2.".)
        const raw = typeof info === 'string' ? info : typeof info === 'number' ? String(info) : '';
        const n = parseInt(raw, 10);
        if (!Number.isNaN(n)) {
          this.robotState.hardwareVersion = `${Math.floor(n / 10)}.${n % 10}`;
        }
        break;
      }
      case 'get_software_version.sh': {
        if (typeof info === 'string') {
          this.robotState.softwareVersion = info;
          this.unistorePage?.setFirmware(info);
          // G1 ≥ 1.5.3 swaps in the mimic-motion gesture set (the Explorer
          // reads the same script for its firmware check).
          if (cloudApi.connectFamily === 'G1' && setG1FirmwareVersion(info)) this.actionBar?.refresh();
        }
        break;
      }
      case 'get_rfpower.sh': {
        // Bound when info == "1", off otherwise. RemoteBindActivity.kt:95
        // compares `info` against IcyHeaders.REQUEST_HEADER_ENABLE_METADATA_VALUE
        // — an ExoPlayer constant whose value is literally the string "1"
        // (so reading the decompiled Kotlin as `info == "enable"` is
        // misleading; the wire value is "1"/"0").
        const infoStr = typeof info === 'string' ? info.trim() : '';
        const on = infoStr === '1';
        this.settingsState.remoteSwitchOn = on;
        this.settingsPage?.setState({ remoteSwitchOn: on });
        this.settingsDrawer?.setState({ remoteSwitchOn: on });
        // If the switch is on, fetch the bound ID — APK does the same.
        if (on) this.runBashScript('get_rfid.sh');
        else {
          this.settingsPage?.setState({ remoteId: '' });
          this.settingsDrawer?.setState({ remoteId: '' });
        }
        break;
      }
      case 'get_rfid.sh': {
        const rid = typeof info === 'string' ? info.trim() : '';
        this.settingsState.remoteId = rid;
        this.settingsPage?.setState({ remoteId: rid });
        this.settingsDrawer?.setState({ remoteId: rid });
        break;
      }
      case 'demarcate_turnon_clicker.sh': {
        // Succeeded — radio is on. Re-fetch ID if we don't have one yet.
        this.settingsState.remoteSwitchOn = true;
        this.settingsPage?.setState({ remoteSwitchOn: true });
        this.settingsDrawer?.setState({ remoteSwitchOn: true });
        if (!this.settingsState.remoteId) this.runBashScript('get_rfid.sh');
        break;
      }
      case 'demarcate_turnoff_clicker.sh': {
        this.settingsState.remoteSwitchOn = false;
        this.settingsState.remoteId = '';
        this.settingsPage?.setState({ remoteSwitchOn: false, remoteId: '' });
        this.settingsDrawer?.setState({ remoteSwitchOn: false, remoteId: '' });
        break;
      }
      case 'set_remote_id.sh': {
        // APK refetches the ID on success — do the same.
        this.runBashScript('get_rfid.sh');
        break;
      }
      case 'get_whole_packet_version.sh':
      default: {
        const v = typeof info === 'string' ? info : (result || (typeof d.data === 'string' ? d.data : ''));
        if (v) this.robotState.firmwareVersion = v;
        break;
      }
    }

    if (this.currentScreen === 'status' && this.statusPage) {
      this.statusPage.update(this.robotState);
    }
  }

  /** mcf 1:1 (the app's sQ): when a Lock/Run/StaticWalk/Endurance command is
   *  acked with code 0, seed go2McfLast so the highlight holds even while the
   *  robot reports BalanceStand in error_code. Correlated by request id, which
   *  the robot echoes in header.identity.id. */
  private handleSportResponse(data: unknown): void {
    if (this.mcfSeedPending.size === 0) return;
    const d = data as { header?: { identity?: { id?: number }; status?: { code?: number } } };
    const id = d.header?.identity?.id;
    if (id === undefined) return;
    const seed = this.mcfSeedPending.get(id);
    if (seed === undefined) return;
    this.mcfSeedPending.delete(id);
    if (d.header?.status?.code === 0) go2McfSeedState(seed);
  }

  private handleMotionSwitcherResponse(data: unknown): void {
    const d = data as {
      header?: { identity?: { api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    if (d.header?.status?.code === 0 && typeof d.data === 'string') {
      try {
        const parsed = JSON.parse(d.data) as { name?: string; mode?: string };
        this.robotState.motionMode = parsed.name || parsed.mode || d.data;
      } catch {
        this.robotState.motionMode = d.data;
      }
      if (this.currentScreen === 'status' && this.statusPage) {
        this.statusPage.update(this.robotState);
      }
    }
  }

  private handleRobotStateResponse(data: unknown): void {
    // Generic response group is emitted upstream in handleTopicMessage
    // via logResponse(). This method only handles the *behavioural*
    // side-effects (ServiceSwitch protected-status, re-fetch).
    const d = data as {
      header?: { identity?: { api_id?: number }; status?: { code?: number } };
      data?: string;
    };
    const apiId = d.header?.identity?.api_id;

    // ServiceSwitch response (1001) — when the toggle succeeds, re-fetch
    // the service list so the UI reflects the new state.
    if (apiId === 1001) {
      if (typeof d.data === 'string') {
        try {
          const parsed = JSON.parse(d.data) as { status?: number };
          if (parsed.status === 5) {
            // Protected service error (5202) — logResponse already
            // warned on the non-zero header code; flag the specific
            // sub-status for clarity.
            log.ui.warn('[robot_state] service-switch: protected service (status=5)');
          }
        } catch { /* ignore */ }
      }
      this.requestServiceReport();
    }
  }

  /** G1 machine/robot-type response (rt/api/robot_type_service, api 1001).
   *  Payload JSON carries `robot_type` as a string number; store it and
   *  refresh the Status → System tile. */
  private handleRobotTypeResponse(data: unknown): void {
    const d = data as { data?: unknown };
    try {
      let inner: any = d?.data;
      if (typeof inner === 'string') inner = JSON.parse(inner);
      const raw = inner?.robot_type;
      const num = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
      if (!Number.isNaN(num)) {
        this.robotState.machineType = num;
        if (this.currentScreen === 'status' && this.statusPage) {
          this.statusPage.update(this.robotState);
        }
      }
    } catch (err) {
      log.ui.error('robot_type parse failed:', err);
    }
  }

  private handleServiceState(data: unknown): void {
    // rt/servicestate may arrive as a JSON string (double-encoded) or parsed array
    let entries: Array<{ name: string; status: number; protect: number | boolean; version?: string }>;
    if (typeof data === 'string') {
      try {
        entries = JSON.parse(data);
      } catch {
        log.ui.warn('[go2:ui] Failed to parse service state string');
        return;
      }
    } else if (Array.isArray(data)) {
      entries = data;
    } else {
      return;
    }

    this.serviceEntries = entries.map((e) => ({
      name: e.name,
      status: e.status,
      protect: !!e.protect,  // convert 0/1 to boolean
      version: e.version || '',
    }));

    if (this.currentScreen === 'services' && this.servicesPage) {
      this.servicesPage.update(this.serviceEntries);
    }
  }

  private requestServiceReport(): void {
    // API 1002: SetReportFreq — tells robot to publish service list to rt/servicestate
    // Duration 60s, auto-repeat before expiry
    this.publishRequestLogged(
      RTC_TOPIC.ROBOT_STATE,
      1002,
      JSON.stringify({ interval: 2, duration: 60 }),
      { label: 'robot_state/set-report-freq' },
    );

    // Clear any existing timer and set up auto-repeat before the 60s expires
    if (this.serviceReportTimer) clearInterval(this.serviceReportTimer);
    this.serviceReportTimer = setInterval(() => {
      if (this.currentScreen === 'services' && this.dataHandler) {
        this.publishRequestLogged(
          RTC_TOPIC.ROBOT_STATE,
          1002,
          JSON.stringify({ interval: 2, duration: 60 }),
          { label: 'robot_state/set-report-freq (repeat)' },
        );
      } else {
        // Stop repeating if we left the services screen
        if (this.serviceReportTimer) {
          clearInterval(this.serviceReportTimer);
          this.serviceReportTimer = null;
        }
      }
    }, 50_000); // Re-request at 50s (before 60s expiry)
  }

  private toggleService(name: string, enable: boolean): void {
    // API 1001: ServiceSwitch
    this.publishRequestLogged(
      RTC_TOPIC.ROBOT_STATE,
      1001,
      JSON.stringify({ name, switch: enable ? 1 : 0 }),
      { label: `robot_state/service-switch ${name}=${enable ? 'on' : 'off'}` },
    );
  }

  // ── Audio PTT ──

  private async onPttStart(): Promise<void> {
    if (this.pttActive || !this.dataHandler) return;
    this.pttActive = true;

    try {
      this.audioRecorder = new AudioRecorder();
      await this.audioRecorder.start();
      this.publishRequestLogged(RTC_TOPIC.AUDIOHUB, 4001, '{}', { label: 'audiohub/enter-megaphone' });
    } catch (err) {
      log.ui.error('PTT audio start failed:', err);
      this.pttActive = false;
    }
  }

  private async onPttEnd(): Promise<void> {
    if (!this.pttActive || !this.dataHandler) return;
    this.pttActive = false;

    try {
      const wav = await this.audioRecorder?.stop();
      this.audioRecorder?.destroy();
      this.audioRecorder = null;

      if (wav) {
        await this.uploadAudioChunks(wav);
      }
      this.publishRequestLogged(RTC_TOPIC.AUDIOHUB, 4002, '{}', { label: 'audiohub/exit-megaphone' });
    } catch (err) {
      log.ui.error('PTT end error:', err);
    }
  }

  private onAudioMonitorStart(): void {
    this.audioMonitorActive = true;
    if (this.audioEl) {
      this.audioEl.play().catch(() => {});
    }
  }

  private onAudioMonitorStop(): void {
    this.audioMonitorActive = false;
    if (this.audioEl) {
      this.audioEl.pause();
    }
  }

  /** Send an audiohub request and resolve with the robot's response payload
   *  (the parsed `data` field). Correlates request→response by request id;
   *  times out after 5 s so callers never hang. */
  private publishAudioRequest(apiId: number, payload: string): Promise<unknown> {
    return new Promise((resolve) => {
      if (!this.dataHandler) {
        resolve(null);
        return;
      }
      const reqId = this.publishRequestLogged(RTC_TOPIC.AUDIOHUB, apiId, payload, {
        label: `audiohub/api-${apiId}`,
      });
      if (reqId === undefined) {
        resolve(null);
        return;
      }
      const timer = window.setTimeout(() => {
        this.audioPending.delete(reqId);
        resolve(null);
      }, 10000);
      this.audioPending.set(reqId, (data) => {
        clearTimeout(timer);
        // Cache list responses so the player can render them instantly.
        if (apiId === 1001 && data != null) this.audioListCache = data;
        resolve(data);
      });
    });
  }

  /** Apply an audiohub play-state push (rt/audiohub/player/state) to the
   *  audio player(s) so the playing indicator tracks the robot. The payload
   *  may arrive as a JSON string or a parsed object. */
  private handleAudioPlayState(data: unknown): void {
    let state: { is_playing?: boolean; current_audio_unique_id?: string | null } | null = null;
    try {
      let d: any = data;
      if (typeof d === 'string') d = JSON.parse(d);
      // Some transports wrap the payload under `.data`.
      if (d && typeof d === 'object' && d.data !== undefined && d.is_playing === undefined) {
        d = typeof d.data === 'string' ? JSON.parse(d.data) : d.data;
      }
      if (d && typeof d === 'object') state = d;
    } catch {
      return;
    }
    if (!state) return;
    this.settingsPage?.setAudioPlayState(state);
    this.settingsDrawer?.setAudioPlayState(state);
  }

  /** G1 play-state signal (rt/audio_msg/filter). The payload is a std_msgs
   *  String whose JSON carries `play_state`; play_state === 0 means playback
   *  stopped, so we clear the player's playing indicator. (G1 never publishes
   *  the Go2-style rt/audiohub/player/state topic.) */
  private handleAudioMsgFilter(data: unknown): void {
    try {
      let d: any = data;
      // std_msgs/String wrapper: { data: "<json>" }
      if (d && typeof d === 'object' && typeof d.data === 'string' && d.play_state === undefined) {
        d = d.data;
      }
      if (typeof d === 'string') d = JSON.parse(d);
      if (!d || typeof d !== 'object' || !('play_state' in d)) return;
      if (Number(d.play_state) === 0) {
        this.settingsPage?.setAudioPlayState({ is_playing: false });
        this.settingsDrawer?.setAudioPlayState({ is_playing: false });
      }
    } catch {
      /* ignore malformed audio_msg */
    }
  }

  /** Route an audiohub response back to the awaiting publishAudioRequest. */
  private handleAudiohubResponse(data: unknown): void {
    const d = data as { header?: { identity?: { id?: number } }; data?: unknown };
    const id = d?.header?.identity?.id;
    if (id === undefined) return;
    const resolver = this.audioPending.get(id);
    if (resolver) {
      this.audioPending.delete(id);
      resolver(d?.data);
    }
  }

  // ── G1 Demo Teaching ──────────────────────────────────────────────────────

  /** Send an arm-service request and await its response. Resolves with the
   *  robot status code (0 = ok; 7404 = FSM unavailable) plus the data payload. */
  private publishArmRequest(apiId: number, payload: string = ''): Promise<{ code: number; data: unknown }> {
    return new Promise((resolve) => {
      // Default to an EMPTY-STRING parameter (not '{}') — the official frontend
      // sends parameter:"" for no-param requests, and the teaching stop (7110
      // with no param) only finalizes when the parameter is empty. Sending
      // '{}' is read as a heartbeat and recording never stops.
      const reqId = this.publishRequestLogged(RTC_TOPIC.G1_ARM_REQUEST, apiId, payload, {
        label: `teaching/api-${apiId}`,
      });
      if (reqId === undefined) { resolve({ code: -1, data: null }); return; }
      const timer = window.setTimeout(() => {
        this.armPending.delete(reqId);
        resolve({ code: -1, data: null });
      }, 10000);
      this.armPending.set(reqId, (r) => { clearTimeout(timer); resolve(r); });
    });
  }

  /** Route an arm/response back to the awaiting publishArmRequest. */
  private handleArmResponse(data: unknown): void {
    const d = data as { header?: { identity?: { id?: number }; status?: { code?: number } }; data?: unknown };
    const id = d?.header?.identity?.id;
    if (id === undefined) return;
    const resolver = this.armPending.get(id);
    if (resolver) {
      this.armPending.delete(id);
      resolver({ code: d?.header?.status?.code ?? 0, data: d?.data });
    }
  }

  /** rt/arm/action/state { id } — drives the teaching create/play state
   *  machine (record: -1 active / 0 saved; play: 0 idle / 99 prep / 100 run). */
  private handleArmActionState(data: unknown): void {
    // The robot streams this ~10×/s as {holding, id, name}. Two readers:
    //  * firmware ≥ 1.5.3 gestures: id = the mimic motion playing (0 idle),
    //    holding = it is holding its pose until released;
    //  * the teaching page (record: id -1 active / 0 saved; play: 0 idle /
    //    99 prep / 100 run).
    let id: number | undefined;
    let holding = false;
    try {
      let v: any = data;
      if (typeof v === 'string') v = JSON.parse(v);
      // Some transports wrap the payload under `.data` (std_msgs/String).
      if (v && typeof v === 'object' && v.id === undefined && v.data !== undefined) {
        v = typeof v.data === 'string' ? JSON.parse(v.data) : v.data;
      }
      if (v && typeof v === 'object' && typeof v.id === 'number') id = v.id;
      holding = !!(v && typeof v === 'object' && v.holding);
    } catch { return; }
    if (id === undefined) return;
    this.g1ArmAction = { id, holding };
    this.teachingPage?.setActionState(id);
  }

  /** G1 firmware ≥ 1.5.3 gesture flow, after the Explorer's v153 handler
   *  (f2e): if a gesture is still playing, end it first — Run interrupts the
   *  Welcome Dance, every other one is released (7100) — wait, then play the
   *  tapped one unless it is the one that was playing (tapping the running
   *  gesture just releases it). Release Arm only does the first half. Mode
   *  rows release a held gesture before switching.
   *
   *  The Explorer waits a fixed second. On 1.5.6 the robot stays in FSM 550
   *  for 1–2 s after a release, until rt/arm/action/state drops to id 0, and
   *  a mode request sent before that (Squat, say) is dropped. So we wait at
   *  least a second and then until the arm state is idle (at most 5 s). */
  private async sendG1V153Action(action: RobotAction): Promise<void> {
    const { id: running, holding } = this.g1ArmAction;
    const isMode = action.g1MimicId === undefined && !action.g1Release;
    const send = (a: { apiId: number; param?: string; name: string }) =>
      this.publishRequestLogged(RTC_TOPIC.SPORT_MOD, a.apiId, a.param, {
        label: `action ${a.name}`,
        extra: { actionName: a.name, family: cloudApi.connectFamily, g1Key: action.g1Key ?? null },
      });
    const settle = async () => {
      const t0 = performance.now();
      await new Promise((r) => setTimeout(r, 1000));
      while (this.g1ArmAction.id !== 0 && performance.now() - t0 < 5000) {
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const endRunning = () => running === G1_WELCOME_DANCE_ID
      ? send({ apiId: G1_STATE_API_ID, param: '{"data":801}', name: 'Run (end Welcome Dance)' })
      : send({ apiId: 7100, param: G1_RELEASE_PARAM, name: 'Release Arm' });
    if (isMode) {
      if (running && holding) {
        endRunning();
        await settle();
      }
      send(action);
      return;
    }
    if (action.g1Release) {
      endRunning();
      return;
    }
    if (running) {
      endRunning();
      await settle();
      if (running === action.g1MimicId) return;
    }
    send(action);
  }

  /** Parse the teaching list response (api 7107). The robot returns
   *  [[presets],[recorded]] — the app shows index [1]. Accepts a JSON string
   *  or an already-parsed value. */
  private parseTeachList(data: unknown): TeachAction[] {
    let v: any = data;
    try { if (typeof v === 'string') v = JSON.parse(v); } catch { return []; }
    const recorded = Array.isArray(v) ? (v.length > 1 ? v[1] : v[0]) : null;
    if (!Array.isArray(recorded)) return [];
    return recorded
      .filter((a) => a && typeof a.name === 'string')
      .map((a) => ({ name: a.name, id: Number(a.id ?? 0), time: Number(a.time ?? 0) }));
  }

  private startTeachHeartbeat(): void {
    this.stopTeachHeartbeat();
    const beat = JSON.stringify({ action_name: '' });
    this.teachHeartbeat = window.setInterval(() => {
      // Keepalive (1 Hz) — sent silently via the raw channel so it doesn't
      // flood the request log during a recording.
      this.dataHandler?.publishRequest(RTC_TOPIC.G1_ARM_REQUEST, G1_TEACH_API.START, beat);
    }, 1000);
  }

  private stopTeachHeartbeat(): void {
    if (this.teachHeartbeat) { clearInterval(this.teachHeartbeat); this.teachHeartbeat = 0; }
  }

  private showTeachingScreen(): void {
    this.currentScreen = 'teaching';
    this.root.innerHTML = '';
    this.root.className = 'app-root teaching-screen';
    this.btStatusIcon?.setVisible(true); this.themeToggle?.setVisible(true);
    this.accountStatusIcon?.setVisible(true);
    this.errorsBadgeFloating?.setVisible(true);

    this.teachingPage = new TeachingPage(this.root, () => this.goToHub(), {
      getList: async () => {
        const r = await this.publishArmRequest(G1_TEACH_API.LIST, '');
        return this.parseTeachList(r.data);
      },
      play: async (name) => (await this.publishArmRequest(G1_TEACH_API.PLAY, JSON.stringify({ action_name: name }))).code,
      stopPlay: () => { void this.publishArmRequest(G1_TEACH_API.ARM_TEACH); },
      damp: () => { this.publishRequestLogged(RTC_TOPIC.SPORT_MOD, G1_SPORT_DAMP, JSON.stringify({ data: 1 }), { label: 'teaching/damp' }); },
      rename: async (oldName, newName) =>
        (await this.publishArmRequest(G1_TEACH_API.RENAME, JSON.stringify({ pre_name: oldName, new_name: newName }))).code,
      remove: async (name) => (await this.publishArmRequest(G1_TEACH_API.DELETE, JSON.stringify({ action_name: name }))).code,
      startRecord: async (name) => {
        const r = await this.publishArmRequest(G1_TEACH_API.START, JSON.stringify({ action_name: name }));
        if (r.code === 0) this.startTeachHeartbeat();
        return r.code;
      },
      stopRecord: async () => {
        this.stopTeachHeartbeat();
        return (await this.publishArmRequest(G1_TEACH_API.START)).code; // no param = finalize
      },
      pauseRecord: (pause) => { void this.publishArmRequest(G1_TEACH_API.PAUSE, JSON.stringify({ pause })); },
      deleteRecord: (name) => {
        this.stopTeachHeartbeat();
        void this.publishArmRequest(G1_TEACH_API.DELETE, JSON.stringify({ action_name: name }));
      },
    });
  }

  private async handleAudioUpload(file: File, onProgress?: (pct: number) => void): Promise<void> {
    if (!this.dataHandler) return;

    try {
      // The robot's audiohub only accepts WAV, so decode-and-re-encode any
      // picked file (MP3/OGG/M4A/WAV) to 16-bit PCM WAV before uploading.
      const wav = await convertFileToWav(file);
      const bytes = new Uint8Array(wav);

      // Enforce the robot's 10 MB ceiling (post-conversion). At 16 kHz mono
      // that's ~5 minutes of audio.
      const MAX_BYTES = 10 * 1024 * 1024;
      if (bytes.length > MAX_BYTES) {
        const mb = (bytes.length / 1024 / 1024).toFixed(1);
        const mins = Math.floor((MAX_BYTES - 44) / (16000 * 2) / 60);
        alert(
          `Converted audio is ${mb} MB — over the robot's 10 MB limit.\n` +
          `Please pick a clip under ~${mins} minutes.`,
        );
        throw new Error('audio exceeds 10MB after conversion');
      }

      const filename = file.name.replace(/\.[^/.]+$/, '');
      await this.uploadWavToLibrary(wav, filename, onProgress);
    } catch (err) {
      log.ui.error('Audio upload failed:', err);
      throw err;
    }
  }

  /** Save a WAV buffer to the robot's audio library via api 2001 (chunked,
   *  base64, 60 KB blocks). Used by both file upload and the player's record
   *  button — both persist a named entry that shows up in the list (unlike the
   *  megaphone PTT path, which only broadcasts live and saves nothing). */
  private async uploadWavToLibrary(
    wav: ArrayBuffer,
    filename: string,
    onProgress?: (pct: number) => void,
  ): Promise<void> {
    const bytes = new Uint8Array(wav);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    const base64Data = btoa(binary);

    const createTime = Math.floor(Date.now() / 1000);
    const chunkSize = 61440;
    const chunks: string[] = [];
    for (let i = 0; i < base64Data.length; i += chunkSize) {
      chunks.push(base64Data.substring(i, i + chunkSize));
    }

    for (let i = 0; i < chunks.length; i++) {
      const payload = {
        current_block_index: i + 1,
        total_block_number: chunks.length,
        current_block_size: chunks[i].length,
        block_content: chunks[i],
        file_name: filename,
        file_type: 'wav',
        create_time: createTime,
        file_size: bytes.length,
      };
      await this.publishAudioRequest(2001, JSON.stringify(payload));
      onProgress?.(Math.round(((i + 1) / chunks.length) * 100));
    }
  }

  // ── Audio player record (saves to library, unlike the megaphone PTT) ──

  private async onAudioPlayerRecordStart(): Promise<void> {
    if (this.audioRecorder) return;
    try {
      this.audioRecorder = new AudioRecorder();
      await this.audioRecorder.start();
    } catch (err) {
      log.ui.error('Audio record start failed:', err);
      this.audioRecorder?.destroy();
      this.audioRecorder = null;
      throw err;
    }
  }

  private async onAudioPlayerRecordStop(onProgress?: (pct: number) => void): Promise<void> {
    const recorder = this.audioRecorder;
    this.audioRecorder = null;
    if (!recorder) return;
    try {
      const wav = await recorder.stop();
      recorder.destroy();
      if (!wav) return; // too short / cancelled
      // Auto-name with the local time; user can rename via the kebab menu.
      const d = new Date();
      const pad = (n: number) => n.toString().padStart(2, '0');
      const name = `Rec ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      await this.uploadWavToLibrary(wav, name, onProgress);
    } catch (err) {
      log.ui.error('Audio record save failed:', err);
      recorder.destroy();
      throw err;
    }
  }

  private async uploadAudioChunks(wav: ArrayBuffer): Promise<void> {
    if (!this.dataHandler) return;

    const base64 = Array.from(new Uint8Array(wav))
      .map(b => String.fromCharCode(b))
      .join('');
    const b64Str = btoa(base64);
    const chunkSize = 61440;
    const chunks = [];

    for (let i = 0; i < b64Str.length; i += chunkSize) {
      chunks.push(b64Str.substring(i, i + chunkSize));
    }

    for (let i = 0; i < chunks.length; i++) {
      const payload = {
        current_block_index: i + 1,
        total_block_number: chunks.length,
        current_block_size: chunks[i].length,
        block_content: chunks[i],
      };
      await this.publishRequestAsync(RTC_TOPIC.AUDIOHUB, 4003, JSON.stringify(payload));
    }

    // Calculate playback duration: (wav_size - 44_header_bytes) / (16000_hz * 2_bytes_per_sample)
    const playbackDuration = (wav.byteLength - 44) / (16000 * 2);
    // Wait for audio to finish playing before exiting megaphone mode
    // Add 500ms buffer for safety
    const delayMs = Math.ceil(playbackDuration * 1000) + 500;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }

  private publishRequestAsync(topic: string, apiId: number, parameter?: string): Promise<void> {
    return new Promise((resolve) => {
      this.publishRequestLogged(topic, apiId, parameter, { label: `audiohub/upload-chunk` });
      // Small delay between chunks to avoid overwhelming the channel
      setTimeout(resolve, 50);
    });
  }

  // ── Connection ──

  private async connect(config: ConnectionConfig): Promise<void> {
    if (this.webrtc) {
      this.disconnect();
      return;
    }

    this.connectionConfig = config;
    this.connectionPanel?.setConnecting(true);
    this.connectionPanel?.setStatus('Connecting...', 'info');

    const callbacks: ConnectionCallbacks = {
      onStateChange: (state: ConnectionState) => this.onStateChange(state),
      onValidated: () => {
        this.connectionPanel?.setStatus('Validated!', 'success');
        setTimeout(() => {
          this.enableVideoAndSubscribe();
          this.showHubScreen();
        }, 500);
      },
      onMessage: (msg: DataChannelMessage) => {
        if (this.dataHandler) this.dataHandler.handleMessage(msg);
      },
      onVideoTrack: (stream: MediaStream) => {
        this.videoStream = stream;
        this.pipCamera?.setStream(stream);
        this.mappingPage?.setStream(stream);
        this.g1SlamPage?.setStream(stream);
        if (this.viewMode === 'video' && this.videoBg) {
          this.videoBg.srcObject = stream;
          this.videoBg.style.display = 'block';
          if (this.noiseBgCanvas) this.noiseBgCanvas.style.display = 'none';
          this.stopBgNoise();
        }
      },
      onAudioTrack: (stream: MediaStream) => {
        if (!this.audioEl) {
          this.audioEl = document.createElement('audio');
          this.audioEl.style.cssText = 'position:absolute;width:0;height:0;opacity:0;';
          document.body.appendChild(this.audioEl);
        }
        this.audioEl.srcObject = stream;
      },
    };

    const onStep = (msg: string) => this.connectionPanel?.setStatus(msg, 'info');

    try {
      if (config.mode === 'STA-T') {
        // Remote: kick off WebRTC immediately — same UX as Local/AP. The
        // hub is shown in the onValidated callback.
        if (!config.token) throw new Error('Not logged in');
        if (!config.serialNumber) throw new Error('No robot selected');
        this.webrtc = await connectRemote(config.serialNumber, config.token, callbacks, onStep);
      } else {
        if (!config.ip) throw new Error('IP address required');
        this.webrtc = await connectLocal(config.ip, config.mode, callbacks, onStep, {
          sn: config.serialNumber,
          promptKey: (sn, opts) => promptAesKey(sn, opts),
        });
      }
      this.dataHandler = new DataChannelHandler(this.webrtc, callbacks);
      // Wire the error-message handler immediately — the robot sends its first
      // "errors" snapshot the same tick as "Validation Ok.", which is BEFORE
      // the onValidated callback runs. Don't wait for validation here.
      this.dataHandler.onErrorMessage = (type, data) => this.errorStore.applyWireMessage(type, data);
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Connection failed';
      this.connectionPanel?.setStatus(friendlyConnectError(raw), 'error');
      this.connectionPanel?.setConnecting(false);
      this.webrtc?.close();
      this.webrtc = null;
    }
  }

  private onStateChange(state: ConnectionState): void {
    switch (state) {
      case 'connecting':
        this.connectionPanel?.setStatus('WebRTC connecting...', 'info');
        break;
      case 'connected':
        this.connectionPanel?.setConnected(true);
        this.connectionPanel?.setStatus('Connected, awaiting validation...', 'info');
        break;
      case 'disconnected':
        if (this.currentScreen === 'connection') {
          // Failure during the initial handshake (e.g. 429 from con_ing,
          // peer reject). The catch block in connect() owns the error
          // message and webrtc cleanup; just reset the button state and
          // let the user see the panel error / retry. Calling disconnect()
          // here would wipe the panel and dump them to the landing screen
          // before the error message ever rendered.
          this.connectionPanel?.setConnecting(false);
        } else {
          // Lost connection while in hub/control/status — show message and go back
          this.disconnect();
          this.connectionPanel?.setStatus('Connection lost — robot disconnected', 'error');
        }
        break;
      case 'failed':
        if (this.currentScreen === 'connection') {
          this.connectionPanel?.setStatus('WebRTC connection failed — check network', 'error');
          this.connectionPanel?.setConnecting(false);
          this.webrtc?.close();
          this.webrtc = null;
        } else {
          this.disconnect();
          this.connectionPanel?.setStatus('WebRTC connection failed — check network', 'error');
        }
        break;
    }
  }

  // ── Robot Commands ──

  private sendStop(active: boolean): void {
    this.emergencyStopped = active;
    if (!active) return;
    // E-stop sends a priority Damp request. For G1/R1 the damp command
    // is encoded as api_id=7101 (G1State) with parameter {"data":1};
    // for Go2 it's the plain api_id=1001 (Damp). Both go to SPORT_MOD
    // with header.policy.priority=1 so the FSM bypasses the current
    // command queue. The old code sent Go2's StopMove + Damp on every
    // family, which G1 silently rejects with code 7404.
    if (isG1Family(cloudApi.connectFamily)) {
      this.publishRequestLogged(
        RTC_TOPIC.SPORT_MOD,
        7101,
        '{"data":1}',
        { priority: true, label: 'estop g1: damp (G1State data=1)' },
      );
    } else if (cloudApi.connectFamily === 'As2') {
      this.publishRequestLogged(
        RTC_TOPIC.SPORT_MOD,
        AS2_CMD.Damp,
        '{}',
        { priority: true, label: 'estop as2: damp' },
      );
    } else {
      this.publishRequestLogged(
        RTC_TOPIC.SPORT_MOD,
        SPORT_CMD.Damp,
        '{}',
        { priority: true, label: 'estop go2: damp' },
      );
    }
  }

  // ── Emergency-stop lockout ──
  //
  // While the e-stop is engaged the APK rejects joystick + action-bar
  // commands and surfaces a throttled toast (`ToastMsg("toastMsg_2")`)
  // — see `main-h84O7oJU.js` useOperaBarHook + useRTC handler. We do
  // the same: every guarded callsite calls `notifyEstopBlocked()` and
  // the throttle ensures the message never flashes more than once per
  // second even if the user keeps jiggling the joystick.
  private emergencyStopped = false;
  private estopToastEl: HTMLElement | null = null;
  private estopToastTimer: ReturnType<typeof setTimeout> | null = null;
  private estopToastLastShownAt = 0;

  /** True when the e-stop is engaged. Joystick + sport-action paths
   *  check this and bail with a toast rather than publishing. */
  private isEmergencyStopped(): boolean {
    return this.emergencyStopped;
  }

  /** Throttled "release the emergency stop first" toast — shows at most
   *  once per second, auto-dismisses after ~2.5 s. Mounts onto the
   *  control overlay so it sits below the navbar's e-stop button. */
  private notifyEstopBlocked(): void {
    this.notifyBlocked('Emergency stop engaged — swipe the red bar right to release.');
  }

  /** R1 click-time rules, mirroring the official webview's opera-bar handler
   *  (`switch (H)` in index-BXEK_QdB.js). It greys nothing out; it just
   *  refuses two cases on the way out:
   *    • Zero Torque unless the robot is already damping — the webview shows
   *      toastMsg_29 ("Please confirm that you are currently in the damping
   *      state") and sends nothing. The robot agrees: every locomotion state
   *      black-lists ZeroTorque, so it would answer 1001 anyway.
   *    • Run while already running — a no-op there, so don't spam the FSM.
   *  Returns false to swallow the click. */
  private r1ClickGuard(action: RobotAction): boolean {
    if (cloudApi.connectFamily !== 'R1' || action.apiId !== G1_STATE_API_ID) return true;
    const state = r1ModeToState(this.robotState.mode);
    if (action.g1Key === G1_STATE.ZeroTorque && state !== G1_STATE.Damp) {
      this.notifyBlocked('Zero Torque needs the robot to be in Damping first.');
      return false;
    }
    return !(action.g1Key === G1_STATE.Run && state === G1_STATE.Run);
  }

  /** Shared transient toast used by the guarded paths. Throttled to once per
   *  second so a held joystick (or a jabbed action row) can't strobe it. */
  private notifyBlocked(message: string, durationMs = 2500): void {
    const now = performance.now();
    if (now - this.estopToastLastShownAt < 1000) return;
    this.estopToastLastShownAt = now;

    if (this.estopToastTimer) clearTimeout(this.estopToastTimer);
    if (!this.estopToastEl) {
      this.estopToastEl = document.createElement('div');
      this.estopToastEl.className = 'estop-blocked-toast';
      (this.controlUi ?? document.body).appendChild(this.estopToastEl);
    }
    this.estopToastEl.textContent = message;
    this.estopToastEl.classList.add('show');
    this.estopToastTimer = setTimeout(() => {
      this.estopToastEl?.classList.remove('show');
    }, durationMs);
  }

  private clearEstopToast(): void {
    if (this.estopToastTimer) {
      clearTimeout(this.estopToastTimer);
      this.estopToastTimer = null;
    }
    this.estopToastEl?.remove();
    this.estopToastEl = null;
  }

  private sendRadarToggle(enabled: boolean): void {
    this.settingsState.radarOn = enabled;
    this.publishRequestLogged(
      RTC_TOPIC.OBSTACLES_AVOID, 1001,
      JSON.stringify({ enable: enabled }),
      { label: `obstacles_avoid/set-radar ${enabled ? 'on' : 'off'}` },
    );
  }

  private sendLidarToggle(enabled: boolean): void {
    this.settingsState.lidarOn = enabled;
    if (cloudApi.connectFamily === 'As2') {
      // Its driver has no off switch: stop the stream to us instead.
      if (enabled) this.dataHandler?.subscribe(RTC_TOPIC.LIDAR_ARRAY);
      else this.dataHandler?.unsubscribe(RTC_TOPIC.LIDAR_ARRAY);
      if (!enabled) this.scene3d?.voxelMap.clear();
      return;
    }
    const state = enabled ? 'ON' : 'OFF';
    for (let i = 0; i < 5; i++) {
      setTimeout(() => this.dataHandler?.publish(RTC_TOPIC.LIDAR_SWITCH, state), i * 100);
    }
    if (!enabled) this.scene3d?.voxelMap.clear();
    this.scene3d?.robotModel.setRadarSpinning(enabled);
  }

  private sendLamp(level: number): void {
    this.settingsState.brightness = level;
    this.publishRequestLogged(
      RTC_TOPIC.VUI, 1005,
      JSON.stringify({ brightness: level }),
      { label: `vui/set-brightness ${level}` },
    );
  }

  /** Set the RGB status LED to a named colour (vui api_id 1007). `time` is the
   *  on-duration in seconds (999 ≈ persistent, matching the app); `flash_cycle`
   *  is the blink period in milliseconds (the SDK example uses 500). Colours:
   *  white/red/yellow/blue/green/cyan/purple. */
  private sendLed(color: string, blink: boolean): void {
    const param: Record<string, unknown> = { color, time: 999 };
    if (blink) param.flash_cycle = 500;
    this.publishRequestLogged(
      RTC_TOPIC.VUI, 1007,
      JSON.stringify(param),
      { label: `vui/led-set ${color}${blink ? ' blink' : ''}` },
    );
  }

  /** Turn the RGB status LED off (vui api_id 1008). */
  private sendLedOff(): void {
    this.publishRequestLogged(
      RTC_TOPIC.VUI, 1008, '{}',
      { label: 'vui/led-quit' },
    );
  }

  private sendVolume(level: number): void {
    this.settingsState.volume = level;
    if (isG1Family(cloudApi.connectFamily)) {
      // G1 speaker volume is on the voice service, scale 0-100; map our 0-10
      // slider level back up (×10).
      this.publishRequestLogged(
        RTC_TOPIC.VOICE, 1006,
        JSON.stringify({ volume: level * 10 }),
        { label: `voice/set-volume ${level * 10}` },
      );
    } else {
      this.publishRequestLogged(
        RTC_TOPIC.VUI, 1003,
        JSON.stringify({ volume: level }),
        { label: `vui/set-volume ${level}` },
      );
    }
  }

  /** Toggle the dog's RF remote-control radio. APK fires
   *  demarcate_turnon_clicker.sh / demarcate_turnoff_clicker.sh via the
   *  BashRunner topic; the on path also re-fetches the bound ID. */
  private sendRemoteSwitch(enabled: boolean): void {
    this.runBashScript(enabled ? 'demarcate_turnon_clicker.sh' : 'demarcate_turnoff_clicker.sh');
  }

  /** Bind a new BLE remote by ID — APK fires set_remote_id.sh <id>.
   *  Response is followed by an automatic get_rfid.sh re-read. */
  private sendRemoteIdSet(id: string): void {
    const trimmed = id.trim();
    if (!trimmed) return;
    this.runBashScript(`set_remote_id.sh ${trimmed}`);
  }

  /** Toggle the cloud / internet remote-connection permission.
   *  rt/api/rm_con/request — api_id 1002, params { enable_status: 2|1 }.
   *  enable_status == 2 means enabled. Verified from NetPermissionModel.kt. */
  private sendInternetRemote(enabled: boolean): void {
    this.settingsState.internetRemoteOn = enabled;
    this.publishRequestLogged(
      RTC_TOPIC.PERMISSION_NET,
      1002,
      JSON.stringify({ enable_status: enabled ? 2 : 1 }),
      { label: `permission_net/set ${enabled ? 'on' : 'off'}` },
    );
  }

  private disconnect(): void {
    const wasRemote = this.connectionConfig?.mode === 'STA-T';

    this.stopJoystickLoop();
    this.setActiveInputSource(null);
    this.stopBgNoise();
    this.dataHandler?.destroy();
    this.dataHandler = null;
    this.webrtc?.close();
    this.webrtc = null;
    this.videoStream = null;
    this.videoBg = null;
    this.noiseBgCanvas = null;
    this.pipCamera?.destroy();
    this.pipCamera = null;
    this.navBar = null;
    this.actionBar = null;
    this.settingsDrawer?.destroy();
    this.settingsDrawer = null;
    this.audioEl?.pause();
    this.audioEl?.remove();
    this.audioEl = null;
    this.pttActive = false;
    this.audioMonitorActive = false;
    this.audioRecorder?.destroy();
    this.audioRecorder = null;
    this.audioListCache = null;
    this.audioPending.clear();
    this.armPending.clear();
    this.mcfSeedPending.clear();
    this.stopTeachHeartbeat();
    this.teachingPage?.destroy();
    this.teachingPage = null;
    this.clearEstopToast();
    this.emergencyStopped = false;
    this.statusPage = null;
    this.servicesPage = null;
    this.settingsPage = null;
    this.errorsPage = null;
    this.closeUnistore();
    this.benbenPage?.destroy();
    this.benbenPage = null;
    this.g1SlamPage?.destroy();
    this.g1SlamPage = null;
    this.errorStore.clear();
    this.calibrationPage?.destroy();
    this.calibrationPage = null;
    this.reqAwaits.clear();
    this.mappingPage?.destroy();
    this.mappingPage = null;
    this.accountPage?.destroy();
    this.accountPage = null;
    this.appSettingsPage?.destroy();
    this.appSettingsPage = null;
    this.serviceEntries = [];
    this.settingsState = {
      radarOn: false, lidarOn: true, volume: 0, brightness: 0, waistLocked: false,
      remoteSwitchOn: false, remoteId: '', internetRemoteOn: false,
      inputSources: [], activeInputSourceId: null,
    };
    if (this.serviceReportTimer) {
      clearInterval(this.serviceReportTimer);
      this.serviceReportTimer = null;
    }
    this.scene3d?.destroy();
    this.scene3d = null;
    this.viewMode = 'three';
    if (this.sceneToastTimer) { clearTimeout(this.sceneToastTimer); this.sceneToastTimer = null; }
    this.sceneToastEl?.remove();
    this.sceneToastEl = null;

    // Auto-connect means the hub is always backed by an active WebRTC
    // session. On disconnect (any mode) drop back to landing — re-entering
    // Connect → robot will re-establish the session.
    void wasRemote;
    this.connectionConfig = null;
    this.showLandingScreen();
  }
}

/** action_store replies and rt/event/action_store messages carry JSON, either
 *  as a string, as a std_msgs-style { data: "<json>" } wrapper, or already
 *  parsed. Normalise to an object. */
function parseStorePayload(raw: unknown): unknown {
  let v: unknown = raw;
  for (let i = 0; i < 3; i++) {
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch { return {}; }
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (Object.keys(o).length === 1 && typeof o.data === 'string') { v = o.data; continue; }
    }
    break;
  }
  return v ?? {};
}
