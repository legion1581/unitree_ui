import {
  cloudApi,
  type StoreApp,
  type StoreListKind,
} from '../../api/unitree-cloud';

/**
 * UniStore page — Unitree's shared app platform for the G1, ported from the
 * Explorer 2.3.0 store module (com.unitree.store.*, decompiled under
 * reverse_engineer/unitree_apk/G1_R1/2.3.0).
 *
 * Two halves, exactly as the app does it:
 *
 *  Cloud (unistore-api.unitree.com/app/user/action/*, StoreFlowApi):
 *    relate/list   apps linked to this account for this robot ("App Store", type 6)
 *    test/list     the developer's own apps in testing (dev switch, type 7)
 *    token         one-shot download token for app+version+SN
 *    getDeployList "quick deploy" records the website queued for this SN
 *    operDeploy / deployIsDownload  accept/decline a deploy, report it done
 *
 *  Robot (WebRTC service `action_store`, rt/api/action_store/request):
 *    1001 installed list {token:""}          1002 install {token, app_id, version_id}
 *    1008 upgrade (same args, new version)   1003 uninstall {instance_id}
 *    1004 start {token:"", instance_id}      1007 stop {token:"", instance_id}
 *    1013 store-service status
 *  Install/start/stop results arrive as CloudEvents on rt/event/action_store
 *  (type app.installation.success|failed, app.start.success, app.stop.success,
 *   app.uninstallation.success; data.app_id / progress / message).
 *
 * The robot downloads the package itself with the token and runs it as a
 * Docker container (the unistore module on G1 ≥ 1.5.6).
 *
 * The website (unistore.unitree.com) stays available on its own tab. It sits
 * behind Tencent EdgeOne, which answers HTTP 567 to headless browsers and to
 * bursts of requests from one IP; the frame is only loaded when that tab is
 * opened.
 */
export const UNISTORE_URL = 'https://unistore.unitree.com/';

/** Requirements from the UniStore announcement shown on the portal. */
export const UNISTORE_MIN_EXPLORER_APP = '2.3.0';
export const UNISTORE_MIN_G1_OTA = '1.5.6';

/** action_store api ids (com.unitree.webrtc.data.DogApiId STORE_*). */
export const STORE_API = {
  INSTALLED_LIST: 1001,
  INSTALL: 1002,
  DELETE: 1003,
  START: 1004,
  RUN: 1005,
  STOP_ACTION: 1006,
  STOP_APP: 1007,
  UPGRADE: 1008,
  /** Agent event log (GET /api/v1/query/events, newest first). Not used by
   *  Explorer 2.3.0; from action_store_server's ApiId enum. */
  QUERY_EVENTS: 1009,
  MANAGER_GET_EVENTS: 1011,
  MANAGER_UNINSTALL_ALL: 1012,
  MANAGER_GET_STATUS: 1013,
  MANAGER_RESTART: 1014,
  MANAGER_REINSTALL: 1015,
  MANAGER_INSTALL: 1016,
  /** Not in Explorer 2.3.0 (it never runs actions itself); taken from
   *  action_store_server's ApiId enum (debug info): GET
   *  /api/v1/command/app/action/query?instance_id=… on the agent. */
  QUERY_APP_ACTIONS: 1017,
} as const;

/** One playable action of a running app (agent action/query). `kind`
 *  "combined" is the full performance (music + clips), "single" one clip. */
export interface StoreAction {
  id: number | string;
  name?: string;
  key?: string;
  alias?: { en?: string; zh?: string };
  kind?: string;
  duration?: number;
  audio?: boolean;
}

/** com.unitree.data.RobotAppResult — the JSON string inside an action_store
 *  response. `code` "0" = success. */
export interface StoreRobotReply {
  code?: string | number;
  status?: string;
  message?: string;
  data?: { apps?: StoreApp[] } & Record<string, unknown>;
}

/** com.unitree.data.ActionEventBean (CloudEvents envelope). */
export interface StoreRobotEvent {
  type?: string;
  id?: string;
  time?: string;
  source?: string;
  command_id?: string;
  data?: {
    app_id?: string;
    app_name?: string;
    status?: string;
    message?: string;
    progress?: number;
    total_size?: string;
    version?: string;
    instance_id?: string;
    error?: { code?: string | number; message?: string } & Record<string, unknown>;
  };
}

/** What the page needs from the app shell (WebRTC + robot state). */
export interface StoreRobotLink {
  /** Send an action_store request; resolves with the parsed reply. Rejects
   *  on a transport error (header status code != 0) or timeout. */
  request(apiId: number, param: Record<string, unknown>, timeoutMs?: number): Promise<StoreRobotReply>;
  /** Robot serial number from the connection, '' if unknown. */
  serialNumber(): string;
  /** G1 lowstate mode_machine (4 = 23-DOF, 5/6 = 29-DOF), null if unknown. */
  modeMachine(): number | null;
}

type Tab = StoreListKind | 'web';

/** action_store 1013 data (service-manager /api/v1/launcher/query/status). */
interface ServiceStatus {
  runtime_state?: string;
  healthy?: boolean;
  containers?: unknown[];
  processes?: Array<{ name?: string; state?: string }>;
  remote_processes?: Array<{ name?: string; state?: string }>;
  disk?: { pc1?: { total_gb?: number; used_gb?: number; use_pct?: number } };
}

/** service-manager reports process names in Chinese. */
const PROCESS_NAMES: Record<string, string> = {
  '桥接服务端': 'Bridge server',
  '桥接客户端': 'Bridge client',
  '启动器接口程序': 'Launcher API',
  'NX副机': 'NX co-processor',
};

interface Row {
  id: string;
  cloud: StoreApp | null;   // from the selected cloud list
  local: StoreApp | null;   // from the robot (action_store 1001)
}

interface Busy {
  label: string;
  progress: number | null;
}

const SN_KEY = 'unitree_last_sn_g1';
/** service-manager runtime_state values that are still moving. "running" is
 *  a settled state even though it also ends in -ing. */
const TRANSITIONAL_RUNTIME = /^(installing|uninstalling|reinstalling|restarting|downloading|starting|stopping)$/;

export class UnistorePage {
  private container: HTMLElement;
  private req!: HTMLElement;
  private snInput!: HTMLInputElement;
  private acctEl!: HTMLElement;
  private svcEl!: HTMLElement;
  private svcPanel!: HTMLElement;
  private svcBanner!: HTMLElement;
  private svc: ServiceStatus | null = null;
  private svcError = '';
  private svcBusy = '';
  private tabsEl!: HTMLElement;
  private body!: HTMLElement;
  private listView!: HTMLElement;
  private webView: HTMLElement | null = null;
  private deployEl!: HTMLElement;
  private grid!: HTMLElement;
  private msgEl!: HTMLElement;

  private tab: Tab = 'my';
  private cloudList: StoreApp[] = [];
  private localList: StoreApp[] = [];
  private deploys: StoreApp[] = [];
  private busy = new Map<string, Busy>();       // app id → in-flight operation
  /** instance_id → actions (1017); 'loading' while the query is in flight,
   *  an Error string if it failed. Cleared when the app stops. */
  private actionsByInst = new Map<string, StoreAction[] | 'loading' | string>();
  /** instance_id → the action we started and when it should end. */
  private playing = new Map<string, { id: string; name: string; until: number; timer: number }>();
  private pendingDeploy = new Map<string, number>(); // app id → deployRecordId to report
  private loadSeq = 0;
  private destroyed = false;
  private deployTimer: number | null = null;

  constructor(
    parent: HTMLElement,
    private readonly robot: StoreRobotLink,
    onBack: () => void,
    opts: { firmware?: string | null } = {},
  ) {
    this.container = document.createElement('div');
    this.container.className = 'unistore-page';

    // ── Header ───────────────────────────────────────────────────────────
    const header = document.createElement('div');
    header.className = 'page-header';
    const backBtn = document.createElement('button');
    backBtn.className = 'page-back-btn';
    backBtn.innerHTML = `<img src="/sprites/nav-bar-left-icon.png" alt="Back" />`;
    backBtn.addEventListener('click', onBack);
    header.appendChild(backBtn);
    const title = document.createElement('h2');
    title.textContent = 'UniStore';
    header.appendChild(title);
    const tools = document.createElement('div');
    tools.className = 'unistore-tools';
    tools.appendChild(this.toolButton('Reload', RELOAD_SVG, () => this.reload()));
    tools.appendChild(this.toolButton('Website', EXTERNAL_SVG, () => {
      window.open(UNISTORE_URL, '_blank', 'noopener');
    }));
    header.appendChild(tools);
    this.container.appendChild(header);

    // ── Info strip ──────────────────────────────────────────────────────
    const strip = document.createElement('div');
    strip.className = 'unistore-strip';
    this.req = document.createElement('span');
    this.req.className = 'unistore-req';
    strip.appendChild(this.req);
    this.setFirmware(opts.firmware ?? null);

    const snWrap = document.createElement('label');
    snWrap.className = 'unistore-sn';
    snWrap.textContent = 'SN ';
    this.snInput = document.createElement('input');
    this.snInput.type = 'text';
    this.snInput.spellcheck = false;
    this.snInput.placeholder = 'robot serial';
    this.snInput.value = robot.serialNumber() || safeGet(SN_KEY) || '';
    this.snInput.addEventListener('change', () => {
      safeSet(SN_KEY, this.sn());
      this.reload();
    });
    snWrap.appendChild(this.snInput);
    strip.appendChild(snWrap);

    this.acctEl = document.createElement('span');
    this.acctEl.className = 'unistore-acct';
    strip.appendChild(this.acctEl);
    this.svcEl = document.createElement('button');
    this.svcEl.className = 'unistore-svc';
    this.svcEl.title = 'UniStore runtime on the robot';
    this.svcEl.addEventListener('click', () => {
      this.svcPanel.style.display = this.svcPanel.style.display === 'none' ? '' : 'none';
    });
    strip.appendChild(this.svcEl);
    this.container.appendChild(strip);
    this.svcPanel = document.createElement('div');
    this.svcPanel.className = 'unistore-svc-panel';
    this.svcPanel.style.display = 'none';
    this.container.appendChild(this.svcPanel);

    // ── Tabs ────────────────────────────────────────────────────────────
    this.tabsEl = document.createElement('div');
    this.tabsEl.className = 'unistore-tabs';
    for (const [t, label] of [['my', 'App Store'], ['test', 'Developer'], ['web', 'Website']] as Array<[Tab, string]>) {
      const b = document.createElement('button');
      b.className = 'unistore-tab';
      b.dataset.tab = t;
      b.textContent = label;
      b.addEventListener('click', () => this.selectTab(t));
      this.tabsEl.appendChild(b);
    }
    this.container.appendChild(this.tabsEl);

    // ── Body ────────────────────────────────────────────────────────────
    this.body = document.createElement('div');
    this.body.className = 'unistore-body';
    this.listView = document.createElement('div');
    this.listView.className = 'unistore-list page-content';
    this.svcBanner = document.createElement('div');
    this.svcBanner.className = 'unistore-deploy unistore-svc-banner';
    this.svcBanner.style.display = 'none';
    this.listView.appendChild(this.svcBanner);
    this.deployEl = document.createElement('div');
    this.deployEl.className = 'unistore-deploys';
    this.listView.appendChild(this.deployEl);
    this.msgEl = document.createElement('div');
    this.msgEl.className = 'unistore-msg';
    this.listView.appendChild(this.msgEl);
    this.grid = document.createElement('div');
    this.grid.className = 'unistore-grid';
    this.listView.appendChild(this.grid);
    this.body.appendChild(this.listView);
    this.container.appendChild(this.body);

    parent.appendChild(this.container);
    this.selectTab('my');
    // The app polls the quick-deploy queue while the store is open
    // (ApplicationViewModel.startResultPolling); 10 s is gentle on the WAF.
    this.deployTimer = window.setInterval(() => { void this.loadDeploys(); }, 10000);
  }

  destroy(): void {
    this.destroyed = true;
    for (const inst of [...this.playing.keys()]) this.clearPlaying(inst);
    if (this.deployTimer !== null) window.clearInterval(this.deployTimer);
    this.container.remove();
  }

  /** Show the robot's software version against the UniStore minimum. Called
   *  again when get_software_version.sh answers after the page opened. */
  setFirmware(firmware: string | null): void {
    const fw = firmware?.trim();
    const fwOk = fw ? versionAtLeast(fw, UNISTORE_MIN_G1_OTA) : null;
    this.req.innerHTML =
      `G1 OTA ≥ ${UNISTORE_MIN_G1_OTA}` +
      (fw ? ` <b class="${fwOk ? 'ok' : 'bad'}">(robot ${escapeHtml(fw)})</b>` : '');
  }

  /** Called by the app for every message on rt/event/action_store. */
  onRobotEvent(ev: StoreRobotEvent): void {
    if (this.destroyed || !ev?.type) return;
    const d = ev.data ?? {};
    const appId = d.app_id ?? '';
    // The agent's app_name is a placeholder ("fake_name") or the container name.
    const name = this.nameOf(appId) || d.app_name || appId || 'app';
    const type = ev.type;
    if (type.endsWith('.progress') || (typeof d.progress === 'number' && !type.endsWith('.success') && !type.endsWith('.failed'))) {
      const b = this.busy.get(appId);
      if (b && typeof d.progress === 'number') {
        b.progress = d.progress;
        this.render();
      }
      return;
    }
    if (type.endsWith('.failed')) {
      this.busy.delete(appId);
      const why = d.error?.message || d.message || d.status || type;
      this.showMsg(`${name}: ${why}`, 'error');
      void this.loadRobot().then(() => this.render());
      return;
    }
    if (type.endsWith('.success')) {
      this.busy.delete(appId);
      if (type === 'app.installation.success' || type === 'app.upgrade.success') {
        this.showMsg(`${name} installed.`, 'ok');
        const rec = this.pendingDeploy.get(appId);
        if (rec !== undefined) {
          this.pendingDeploy.delete(appId);
          cloudApi.storeDeployIsDownload(1, rec).catch(() => { /* best effort, like the app */ });
        }
      } else if (type === 'app.uninstallation.success') {
        this.showMsg(`${name} uninstalled.`, 'ok');
      }
      void this.loadRobot().then(() => this.render());
    }
  }

  // ── Loading ───────────────────────────────────────────────────────────

  private sn(): string {
    return this.snInput.value.trim();
  }

  private selectTab(t: Tab): void {
    this.tab = t;
    for (const b of Array.from(this.tabsEl.querySelectorAll<HTMLButtonElement>('.unistore-tab'))) {
      b.classList.toggle('active', b.dataset.tab === t);
    }
    if (t === 'web') {
      this.listView.style.display = 'none';
      if (!this.webView) this.webView = this.buildWebView();
      this.webView.style.display = '';
      return;
    }
    this.listView.style.display = '';
    if (this.webView) this.webView.style.display = 'none';
    this.reload();
  }

  private reload(): void {
    if (this.tab === 'web') {
      const f = this.webView?.querySelector('iframe');
      if (f) { f.src = 'about:blank'; window.setTimeout(() => { f.src = UNISTORE_URL; }, 0); }
      return;
    }
    void this.loadAll();
  }

  private async loadAll(): Promise<void> {
    const seq = ++this.loadSeq;
    this.renderAccount();
    const sn = this.sn();
    this.cloudList = [];
    this.showMsg('Loading…', 'info');
    this.render();

    const tasks: Array<Promise<unknown>> = [this.loadRobot(), this.loadServiceStatus()];
    if (cloudApi.isLoggedIn && sn) {
      tasks.push(this.loadCloud(this.tab as StoreListKind, sn), this.loadDeploys());
    }
    const results = await Promise.allSettled(tasks);
    if (seq !== this.loadSeq || this.destroyed) return;

    const errs = results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map((r) => describeError(r.reason))
      // With no runtime the app list can't answer; the banner explains it.
      .filter((m) => !(this.svc?.runtime_state === 'uninstalled' && m.startsWith('Robot app list')));
    if (!cloudApi.isLoggedIn) {
      this.showMsg('Sign in to your Explorer (G1) account on the Account page to see your UniStore apps. Apps already on the robot are listed below.', 'info');
    } else if (!sn) {
      this.showMsg('Enter the robot serial number above — UniStore lists apps per robot.', 'info');
    } else if (errs.length) {
      this.showMsg(errs.join(' · '), 'error');
    } else {
      this.showMsg('', 'info');
    }
    this.render();
  }

  private async loadCloud(kind: StoreListKind, sn: string): Promise<void> {
    const all: StoreApp[] = [];
    for (let page = 1; page <= 10; page++) {
      const p = await cloudApi.storeList(kind, sn, page, 50);
      all.push(...(p.items ?? []));
      if (!p.maxPage || page >= p.maxPage) break;
    }
    if (this.tab === kind) this.cloudList = all;
  }

  private async loadRobot(): Promise<void> {
    try {
      const r = await this.robot.request(STORE_API.INSTALLED_LIST, { token: '' });
      if (!replyOk(r)) throw replyErr(r);
      this.localList = r.data?.apps ?? [];
      for (const inst of [...this.actionsByInst.keys()]) {
        if (!this.localList.some((a) => a.instance_id === inst && isRunning(a))) {
          this.actionsByInst.delete(inst);
          this.clearPlaying(inst);
        }
      }
    } catch (e) {
      this.localList = [];
      throw new Error(`Robot app list: ${describeError(e)}`);
    }
  }

  private async loadServiceStatus(): Promise<void> {
    try {
      const r = await this.robot.request(STORE_API.MANAGER_GET_STATUS, {}, 8000);
      if (!replyOk(r)) throw replyErr(r);
      this.svc = (r.data ?? {}) as ServiceStatus;
      this.svcError = '';
    } catch (e) {
      this.svc = null;
      this.svcError = describeError(e);
    }
    this.renderService();
  }

  /** Store runtime on the robot (service-manager, port 17550 behind
   *  action_store 1012-1016). Commands answer {status:"accepted"} at once;
   *  progress is followed through 1013 (ServiceManageViewModel). */
  private async managerCommand(apiId: number, label: string, confirmText?: string): Promise<void> {
    if (this.svcBusy) return;
    if (confirmText && !confirm(confirmText)) return;
    this.svcBusy = label;
    this.renderService();
    try {
      const r = await this.robot.request(apiId, {}, 30000);
      if (!replyOk(r)) throw replyErr(r);
      this.showMsg(`Store runtime: ${label} started — this can take several minutes.`, 'info');
      const t0 = Date.now();
      let settledAt: number | null = null;
      // Follow 1013 until the launcher settles (or 15 min).
      while (!this.destroyed && Date.now() - t0 < 15 * 60_000) {
        await sleep(4000);
        await this.loadServiceStatus();
        const st = this.svc?.runtime_state ?? '';
        // installing / restarting / uninstalling / … → keep waiting ("running" is settled).
        // Right after (re)start the agent's health check is still warming up
        // (healthy=false for ~10-30 s): give it up to 90 s more to turn healthy.
        if (st && !TRANSITIONAL_RUNTIME.test(st)) {
          if (st !== 'running' || this.svc?.healthy !== false) break;
          settledAt ??= Date.now();
          if (Date.now() - settledAt > 90_000) break;
        }
      }
      this.showMsg(`Store runtime: ${this.svc?.runtime_state ?? this.svcError ?? 'unknown'}.`, this.svc?.healthy ? 'ok' : 'info');
      void this.loadAll();
    } catch (e) {
      this.showMsg(`Store runtime ${label}: ${describeError(e)}`, 'error');
    } finally {
      this.svcBusy = '';
      this.renderService();
    }
  }

  private renderService(): void {
    if (this.destroyed) return;
    const st = this.svc?.runtime_state;
    if (this.svcBusy) {
      this.svcEl.textContent = `Robot store: ${this.svcBusy}…`;
      this.svcEl.dataset.kind = 'warn';
    } else if (this.svc) {
      this.svcEl.textContent = `Robot store: ${st || 'unknown'}${this.svc.healthy === false && st !== 'uninstalled' ? ' (unhealthy)' : ''} ▾`;
      this.svcEl.dataset.kind = this.svc.healthy ? 'ok' : 'bad';
    } else {
      this.svcEl.textContent = `Robot store: ${this.svcError || '…'} ▾`;
      this.svcEl.dataset.kind = this.svcError ? 'bad' : '';
    }

    // Banner when the runtime is missing: nothing can be installed until it is.
    this.svcBanner.innerHTML = '';
    if (!this.svcBusy && st === 'uninstalled') {
      const t = document.createElement('div');
      t.className = 'txt';
      t.textContent = 'The UniStore runtime is not installed on this robot, so apps cannot be installed yet. Installing it sets up Docker and the store services on the robot (several minutes).';
      this.svcBanner.appendChild(t);
      this.svcBanner.appendChild(this.actionBtn('Install runtime', 'primary', false, () => this.managerCommand(STORE_API.MANAGER_INSTALL, 'install')));
    }
    this.svcBanner.style.display = this.svcBanner.childElementCount ? '' : 'none';

    // Detail panel (toggled from the strip).
    this.svcPanel.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'unistore-svc-grid';
    const line = (k: string, v: string, kind = ''): void => {
      const a = document.createElement('span'); a.className = 'k'; a.textContent = k;
      const b = document.createElement('span'); b.className = `v ${kind}`.trim(); b.textContent = v;
      grid.append(a, b);
    };
    if (this.svc) {
      line('Runtime', st || '?');
      line('Healthy', this.svc.healthy ? 'yes' : 'no', this.svc.healthy ? 'ok' : 'bad');
      for (const pr of [...(this.svc.processes ?? []), ...(this.svc.remote_processes ?? [])]) {
        line(PROCESS_NAMES[pr.name ?? ''] ?? pr.name ?? '?', pr.state ?? '?', pr.state === 'running' ? 'ok' : 'bad');
      }
      const pc1 = this.svc.disk?.pc1;
      if (pc1?.total_gb) line('Disk (PC1)', `${pc1.used_gb ?? '?'} / ${pc1.total_gb} GB (${pc1.use_pct ?? '?'}%)`);
      line('Containers', String(this.svc.containers?.length ?? 0));
    } else {
      line('Status', this.svcError || 'not loaded', 'bad');
    }
    this.svcPanel.appendChild(grid);
    const btns = document.createElement('div');
    btns.className = 'unistore-svc-btns';
    const busy = !!this.svcBusy;
    btns.append(
      this.actionBtn('Install', '', busy, () => this.managerCommand(STORE_API.MANAGER_INSTALL, 'install')),
      this.actionBtn('Restart', '', busy, () => this.managerCommand(STORE_API.MANAGER_RESTART, 'restart')),
      this.actionBtn('Reinstall', '', busy, () => this.managerCommand(STORE_API.MANAGER_REINSTALL, 'reinstall',
        'Reinstall the UniStore runtime on the robot? Running apps stop.')),
      this.actionBtn('Uninstall all', 'danger', busy, () => this.managerCommand(STORE_API.MANAGER_UNINSTALL_ALL, 'uninstall',
        'Uninstall the UniStore runtime AND every installed app from the robot?')),
      this.actionBtn('Refresh', '', busy, () => this.loadServiceStatus()),
    );
    this.svcPanel.appendChild(btns);
  }

  private async loadDeploys(): Promise<void> {
    const sn = this.sn();
    if (!cloudApi.isLoggedIn || !sn || this.destroyed) return;
    try {
      const p = await cloudApi.storeDeployList(sn);
      this.deploys = p.items ?? [];
    } catch {
      this.deploys = [];
    }
    if (!this.destroyed) this.renderDeploys();
  }

  // ── Actions ───────────────────────────────────────────────────────────

  private async install(row: Row, opts: { upgrade?: boolean; deployRecordId?: number } = {}): Promise<void> {
    const app = row.cloud;
    if (!app?.versionId) { this.showMsg('No cloud version to install.', 'error'); return; }
    const sn = this.sn();
    if (!sn) { this.showMsg('Robot serial number needed.', 'error'); return; }
    const kind: StoreListKind = this.tab === 'test' ? 'test' : 'my';
    this.setBusy(row.id, opts.upgrade ? 'Updating' : 'Downloading');
    try {
      const token = await cloudApi.storeDownloadToken(app.id, app.versionId, sn, kind);
      const r = await this.robot.request(opts.upgrade ? STORE_API.UPGRADE : STORE_API.INSTALL, {
        token, app_id: app.id, version_id: String(app.versionId),
      }, 30000);
      if (!replyOk(r)) throw replyErr(r);
      if (opts.deployRecordId !== undefined) this.pendingDeploy.set(app.id, opts.deployRecordId);
      // Completion arrives as app.installation.success / .failed. The event
      // crosses agent → zenoh → dds_http_bridge → DDS and can be lost, so also
      // watch the installed list (1001) for the new version.
      const label = opts.upgrade ? 'Updating' : 'Installing';
      this.setBusy(row.id, label);
      const want = String(app.versionId);
      void this.followRobot(row.id, label, commandId(r), () => {
        const l = this.localList.find(a => String(a.id) === row.id);
        return !!l && String(l.versionId ?? '') === want && /installed/i.test(String(l.install_status ?? 'installed'));
      }, `${app.name ?? app.id} installed.`, () => {
        const rec = this.pendingDeploy.get(app.id);
        if (rec !== undefined) {
          this.pendingDeploy.delete(app.id);
          cloudApi.storeDeployIsDownload(1, rec).catch(() => { /* best effort, like the app */ });
        }
      });
    } catch (e) {
      this.busy.delete(row.id);
      this.showMsg(`${app.name ?? app.id}: ${describeError(e)}`, 'error');
      this.render();
    }
  }

  /** Poll the robot's installed list (1001) every 5 s while `id` is still
   *  busy with `label`, until `done()` holds. Covers a lost
   *  rt/event/action_store event; a real event that arrives first clears the
   *  busy state and ends the loop. The agent's event log (1009) is checked
   *  too, so a command the robot rejects (e.g. "cannot uninstall while
   *  running") ends with its error instead of spinning until the timeout. */
  private async followRobot(id: string, label: string, cmdId: string | null, done: () => boolean,
                            okMsg: string, onDone?: () => void, maxMs = 10 * 60_000): Promise<void> {
    const t0 = Date.now();
    while (!this.destroyed && this.busy.get(id)?.label === label) {
      await sleep(5000);
      if (this.busy.get(id)?.label !== label) return;
      try { await this.loadRobot(); } catch { continue; }
      if (done()) {
        this.busy.delete(id);
        this.showMsg(okMsg, 'ok');
        onDone?.();
        this.render();
        return;
      }
      const failed = await this.commandFailure(cmdId, id, t0);
      const timedOut = Date.now() - t0 > maxMs;
      if (failed || timedOut) {
        if (this.busy.get(id)?.label !== label) return;
        this.busy.delete(id);
        this.showMsg(`${this.nameOf(id)}: ${failed ?? `no result from the robot after ${Math.round(maxMs / 60000)} min`}`, 'error');
        this.render();
        return;
      }
    }
  }

  /** The error of a failed agent command, from the event log (1009): the
   *  event with this command_id, or failing that a "*.failed" event for the
   *  app since `since`. null if none (or the log can't be read). */
  private async commandFailure(cmdId: string | null, appId: string, since: number): Promise<string | null> {
    let events: StoreRobotEvent[];
    try {
      const r = await this.robot.request(STORE_API.QUERY_EVENTS, {}, 10000);
      if (!replyOk(r)) return null;
      const d = r.data as { events?: StoreRobotEvent[] } | undefined;
      events = Array.isArray(d?.events) ? d!.events : [];
    } catch {
      return null;
    }
    const ev = events.find((e) => {
      if (!e.type?.endsWith('.failed')) return false;
      if (cmdId) return e.command_id === cmdId;
      return String(e.data?.app_id ?? '') === appId && Date.parse(e.time ?? '') >= since - 2000;
    });
    if (!ev) return null;
    const err = ev.data?.error;
    const why = [err?.message, typeof err?.details === 'string' ? err.details : ''].filter(Boolean).join(': ');
    return why || ev.data?.message || ev.type || 'failed';
  }

  private async startStop(row: Row, start: boolean): Promise<void> {
    const inst = row.local?.instance_id;
    if (!inst) return;
    this.setBusy(row.id, start ? 'Starting' : 'Stopping');
    try {
      const r = await this.robot.request(start ? STORE_API.START : STORE_API.STOP_APP, { token: '', instance_id: inst }, 30000);
      if (!replyOk(r)) throw replyErr(r);
      // app.start.success / app.stop.success follow; refresh now too in case
      // the event topic is quiet.
      window.setTimeout(() => {
        if (this.busy.get(row.id)?.label === (start ? 'Starting' : 'Stopping')) this.busy.delete(row.id);
        void this.loadRobot().then(() => this.render(), () => this.render());
      }, 4000);
    } catch (e) {
      this.busy.delete(row.id);
      this.showMsg(`${this.nameOf(row.id)}: ${describeError(e)}`, 'error');
      this.render();
    }
  }

  private async uninstall(row: Row): Promise<void> {
    const local = row.local;
    if (!local?.instance_id) return;
    if (!confirm(`Uninstall ${local.name ?? row.id} from the robot?`)) return;
    this.setBusy(row.id, 'Uninstalling');
    try {
      if (isRunning(local)) {
        const s = await this.robot.request(STORE_API.STOP_APP, { token: '', instance_id: local.instance_id }, 30000);
        if (!replyOk(s)) throw replyErr(s);
        // Stop is asynchronous ("accepted"); the agent refuses to uninstall
        // a running app, so wait until the installed list shows it stopped.
        const t0 = Date.now();
        for (;;) {
          await sleep(2000);
          await this.loadRobot().catch(() => undefined);
          const l = this.localList.find(a => a.instance_id === local.instance_id);
          if (!l || !isRunning(l)) break;
          if (Date.now() - t0 > 60_000) throw new Error('the app did not stop within 60 s');
        }
      }
      const r = await this.robot.request(STORE_API.DELETE, { instance_id: local.instance_id }, 30000);
      if (!replyOk(r)) throw replyErr(r);
      void this.followRobot(row.id, 'Uninstalling', commandId(r),
        () => !this.localList.some(a => String(a.id) === row.id), `${this.nameOf(row.id)} uninstalled.`,
        undefined, 3 * 60_000);
    } catch (e) {
      this.busy.delete(row.id);
      this.showMsg(`${this.nameOf(row.id)}: ${describeError(e)}`, 'error');
      this.render();
    }
  }

  private async answerDeploy(app: StoreApp, accept: boolean): Promise<void> {
    const rec = app.deployRecordId;
    if (rec === undefined) return;
    try {
      await cloudApi.storeOperDeploy(accept ? 1 : -1, rec);
    } catch (e) {
      this.showMsg(`Deploy: ${describeError(e)}`, 'error');
      return;
    }
    this.deploys = this.deploys.filter((d) => d.deployRecordId !== rec);
    this.renderDeploys();
    if (!accept) return;
    const local = this.localList.find((l) => l.id === app.id) ?? null;
    const row: Row = { id: app.id, cloud: app, local };
    await this.install(row, { upgrade: !!local, deployRecordId: rec });
  }

  // ── Rendering ─────────────────────────────────────────────────────────

  private rows(): Row[] {
    // Mirrors ApplicationViewModel.getShowList: installed apps first (joined
    // to their cloud entry by id), then cloud apps not on the robot. The
    // developer tab only shows installed apps that are in the test list.
    const cloudById = new Map(this.cloudList.map((c) => [c.id, c]));
    const localById = new Map(this.localList.map((l) => [l.id, l]));
    const rows: Row[] = [];
    for (const l of this.localList) {
      const c = cloudById.get(l.id) ?? null;
      if (this.tab === 'test' && !c) continue;
      rows.push({ id: l.id, cloud: c, local: l });
    }
    for (const c of this.cloudList) {
      if (!localById.has(c.id)) rows.push({ id: c.id, cloud: c, local: null });
    }
    return rows;
  }

  private render(): void {
    if (this.destroyed) return;
    this.grid.innerHTML = '';
    const rows = this.rows();
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'unistore-empty';
      empty.innerHTML = `<div class="t">No apps</div><div class="d"></div>`;
      (empty.querySelector('.d') as HTMLElement).textContent = this.tab === 'test'
        ? 'Developer apps you upload on the UniStore website and send for testing show up here.'
        : 'Add apps to this robot on the UniStore website (or use its quick deploy), then reload.';
      this.grid.appendChild(empty);
      return;
    }
    for (const row of rows) this.grid.appendChild(this.card(row));
  }

  private card(row: Row): HTMLElement {
    const app = row.cloud ?? row.local!;
    const card = document.createElement('div');
    card.className = 'unistore-card';

    const iconUrl = app.icon_url || app.cover || row.local?.icon_url || '';
    if (/^https?:\/\//.test(iconUrl)) {
      const icon = document.createElement('img');
      icon.className = 'unistore-icon';
      icon.alt = '';
      icon.referrerPolicy = 'no-referrer';
      icon.loading = 'lazy';
      icon.src = iconUrl;
      card.appendChild(icon);
    } else {
      const ph = document.createElement('div');
      ph.className = 'unistore-icon placeholder';
      ph.textContent = (app.name || app.abbreviation || app.id || '?').trim().charAt(0).toUpperCase();
      card.appendChild(ph);
    }

    const main = document.createElement('div');
    main.className = 'unistore-main';
    const name = document.createElement('div');
    name.className = 'unistore-name';
    name.textContent = app.name || app.abbreviation || app.id;
    main.appendChild(name);

    const meta = document.createElement('div');
    meta.className = 'unistore-meta';
    const parts: string[] = [];
    const cloudVer = row.cloud?.version;
    const localVer = row.local?.version;
    if (localVer) parts.push(`installed v${localVer}`);
    if (cloudVer && cloudVer !== localVer) parts.push(`${localVer ? 'latest' : ''} v${cloudVer}`.trim());
    if (row.cloud?.versionAppPackageSize) parts.push(`${(row.cloud.versionAppPackageSize / 1048576).toFixed(1)} MB`);
    if (app.author) parts.push(app.author);
    meta.textContent = parts.join(' · ');
    main.appendChild(meta);

    const desc = row.cloud?.versionDescription || app.description;
    if (desc) {
      const d = document.createElement('div');
      d.className = 'unistore-desc';
      d.textContent = desc;
      main.appendChild(d);
    }

    const badges = document.createElement('div');
    badges.className = 'unistore-badges';
    if (row.local) {
      const run = isRunning(row.local);
      badges.appendChild(badge(run ? 'Running' : capitalize(row.local.running_status || 'stopped'), run ? 'ok' : 'muted'));
      if (row.local.install_status && row.local.install_status !== 'installed' && row.local.install_status !== 'Installed') {
        badges.appendChild(badge(row.local.install_status, 'warn'));
      }
    }
    const fit = this.fits(row.cloud);
    if (fit === false) badges.appendChild(badge(`Not for this body (${this.dof()}-DOF)`, 'bad'));
    main.appendChild(badges);

    const b = this.busy.get(row.id);
    if (b) {
      const prog = document.createElement('div');
      prog.className = 'unistore-progress';
      const bar = document.createElement('div');
      bar.className = 'bar';
      if (b.progress !== null) bar.style.width = `${Math.max(2, Math.min(100, b.progress))}%`;
      else bar.classList.add('indeterminate');
      prog.appendChild(bar);
      const lbl = document.createElement('span');
      lbl.textContent = b.progress !== null ? `${b.label} ${Math.round(b.progress)}%` : `${b.label}…`;
      prog.appendChild(lbl);
      main.appendChild(prog);
    }
    if (row.local?.instance_id && isRunning(row.local) && !b) main.appendChild(this.actionStrip(row.local.instance_id));
    card.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'unistore-actions';
    const busy = !!b;
    if (!row.local) {
      actions.appendChild(this.actionBtn('Install', 'primary', busy || fit === false || !row.cloud?.versionId, () => this.install(row)));
    } else {
      if (row.cloud && row.cloud.version && row.cloud.version !== row.local.version) {
        actions.appendChild(this.actionBtn('Update', 'primary', busy || fit === false, () => this.install(row, { upgrade: true })));
      }
      if (isRunning(row.local)) actions.appendChild(this.actionBtn('Stop', '', busy, () => this.startStop(row, false)));
      else actions.appendChild(this.actionBtn('Start', 'primary', busy, () => this.startStop(row, true)));
      actions.appendChild(this.actionBtn('Uninstall', 'danger', busy, () => this.uninstall(row)));
    }
    card.appendChild(actions);
    return card;
  }

  private renderDeploys(): void {
    this.deployEl.innerHTML = '';
    for (const app of this.deploys) {
      const el = document.createElement('div');
      el.className = 'unistore-deploy';
      const local = this.localList.find((l) => l.id === app.id);
      const text = document.createElement('div');
      text.className = 'txt';
      const size = app.versionAppPackageSize ? ` · ${(app.versionAppPackageSize / 1048576).toFixed(1)} MB` : '';
      text.textContent = `Quick deploy from the website: ${app.name ?? app.id} v${app.version ?? '?'}${size}` +
        (local ? ` (installed v${local.version ?? '?'})` : '') +
        ' — deploying stops all enabled apps on the robot.';
      el.appendChild(text);
      el.appendChild(this.actionBtn(local ? 'Redeploy' : 'Deploy', 'primary', this.busy.has(app.id), () => this.answerDeploy(app, true)));
      el.appendChild(this.actionBtn('Decline', '', false, () => this.answerDeploy(app, false)));
      this.deployEl.appendChild(el);
    }
  }

  private renderAccount(): void {
    const u = cloudApi.user as { nickname?: string; email?: string; phone?: string } | null;
    if (cloudApi.isLoggedIn) {
      this.acctEl.textContent = `Account: ${u?.nickname || u?.email || u?.phone || 'signed in'}`;
      this.acctEl.dataset.kind = 'ok';
    } else {
      this.acctEl.textContent = 'Account: not signed in';
      this.acctEl.dataset.kind = 'bad';
    }
  }

  private buildWebView(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'unistore-web';
    const note = document.createElement('div');
    note.className = 'unistore-web-note';
    note.textContent = 'The UniStore website. If it shows "请求已被拦截" / 567, Unitree\'s firewall has rate-limited this IP — wait a few minutes, then Reload.';
    wrap.appendChild(note);
    const frame = document.createElement('iframe');
    frame.className = 'unistore-frame';
    frame.title = 'UniStore website';
    // No sandbox: the portal is a full SPA that needs scripts, its own
    // storage and pop-ups for sign-in.
    frame.allow = 'clipboard-read; clipboard-write; fullscreen';
    frame.src = UNISTORE_URL;
    wrap.appendChild(frame);
    this.body.appendChild(wrap);
    return wrap;
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  /** G1 body DOF from lowstate mode_machine (AppInfoViewModel.checkFreeDegree). */
  private dof(): string | null {
    const m = this.robot.modeMachine();
    if (m === 4) return '23';
    if (m === 5 || m === 6) return '29';
    return null;
  }

  /** true / false when the app declares which G1 bodies it supports, null
   *  when it can't be decided (unknown body or no declaration). */
  private fits(app: StoreApp | null): boolean | null {
    const dof = this.dof();
    if (!app || !dof) return null;
    const smf = (app.seriesModelFreeDegrees ?? []).filter((m) => !m.series || m.series === 'G1');
    if (smf.length) return smf.some((m) => String(m.freeDegree) === dof);
    if (app.freeDegrees?.length) return app.freeDegrees.map(String).includes(dof);
    return null;
  }

  private nameOf(id: string): string {
    return this.cloudList.find((c) => c.id === id)?.name
      ?? this.localList.find((l) => l.id === id)?.name
      ?? this.deploys.find((d) => d.id === id)?.name
      ?? '';
  }

  /** Chips for a running app's actions (1017) plus Stop while one plays. */
  private actionStrip(inst: string): HTMLElement {
    const strip = document.createElement('div');
    strip.className = 'unistore-play';
    const acts = this.actionsByInst.get(inst);
    if (acts === undefined) {
      void this.loadActions(inst);
      strip.textContent = 'Loading actions…';
      return strip;
    }
    if (acts === 'loading') { strip.textContent = 'Loading actions…'; return strip; }
    if (typeof acts === 'string') {
      strip.textContent = `Actions unavailable: ${acts} `;
      strip.appendChild(this.actionBtn('Retry', '', false, () => { this.actionsByInst.delete(inst); this.render(); }));
      return strip;
    }
    if (!acts.length) { strip.textContent = 'This app reports no actions.'; return strip; }
    const now = this.playing.get(inst);
    // The combined performance first, then the single clips.
    const sorted = [...acts].sort((a, b) => (a.kind === 'combined' ? 0 : 1) - (b.kind === 'combined' ? 0 : 1));
    for (const a of sorted) {
      const label = actionLabel(a);
      const dur = a.duration ? ` ${a.duration.toFixed(1)} s` : '';
      const btn = this.actionBtn(`▶ ${label}${dur}`, a.kind === 'combined' ? 'primary' : '', !!now, () => this.runAction(inst, a));
      btn.classList.add('chip');
      btn.title = [a.kind, a.audio ? 'with music' : '', a.key].filter(Boolean).join(' · ');
      strip.appendChild(btn);
    }
    if (now) {
      const left = Math.max(0, Math.ceil((now.until - Date.now()) / 1000));
      const st = document.createElement('span');
      st.className = 'unistore-play-now';
      st.textContent = `Playing ${now.name}${left ? ` (~${left} s)` : ''}`;
      strip.appendChild(st);
    }
    strip.appendChild(this.actionBtn('■ Stop action', 'danger chip', false, () => this.stopAction(inst)));
    return strip;
  }

  /** 1017. A just-started app needs a few seconds before its own HTTP
   *  server answers the agent, so failures are retried for ~30 s before the
   *  error (with a Retry button) is shown. */
  private async loadActions(inst: string): Promise<void> {
    this.actionsByInst.set(inst, 'loading');
    let last: unknown = null;
    for (let attempt = 0; attempt < 10 && !this.destroyed; attempt++) {
      if (attempt) await sleep(3000);
      if (this.actionsByInst.get(inst) !== 'loading') return;   // app stopped meanwhile
      try {
        const r = await this.robot.request(STORE_API.QUERY_APP_ACTIONS, { instance_id: inst }, 15000);
        if (!replyOk(r)) throw replyErr(r);
        const list = (r.data as { actions?: StoreAction[] } | undefined)?.actions;
        this.actionsByInst.set(inst, Array.isArray(list) ? list : []);
        this.render();
        return;
      } catch (e) {
        last = e;
        // Apps on the older "sdk2-example-cmd-server" template have no
        // GET /api/action/list (the agent reports HTTP 404). Their
        // /api/action/start ignores the id and runs option 1 (keyboard "s"
        // into the controller), /api/action/stop sends "o": offer one Start.
        if (/HTTP 404/.test(describeError(e))) {
          this.actionsByInst.set(inst, [LEGACY_START_ACTION]);
          this.render();
          return;
        }
      }
    }
    if (this.actionsByInst.get(inst) === 'loading') this.actionsByInst.set(inst, describeError(last));
    this.render();
  }

  /** 1005 → agent POST /api/v1/command/app/action/run. The app's controller
   *  takes over the legs (user-ctrl FSM) and hands back to the official
   *  controller when the clip ends, so the robot must be standing (walk FSM). */
  private async runAction(inst: string, a: StoreAction): Promise<void> {
    const name = actionLabel(a);
    try {
      const r = await this.robot.request(STORE_API.RUN, { instance_id: inst, action_id: String(a.id) }, 15000);
      if (!replyOk(r)) throw replyErr(r);
      this.clearPlaying(inst);
      // + transit / handback; apps without an action list don't say how
      // long they run, so chips unlock again after 30 s.
      const ms = a.duration ? a.duration * 1000 + 2000 : 30_000;
      const timer = window.setInterval(() => {
        const p = this.playing.get(inst);
        if (!p || Date.now() >= p.until) this.clearPlaying(inst);
        this.render();
      }, 1000);
      this.playing.set(inst, { id: String(a.id), name, until: Date.now() + ms, timer });
      this.showMsg(`${name}: started. Keep clear of the robot.`, 'ok');
    } catch (e) {
      this.showMsg(`${name}: ${describeError(e)}`, 'error');
    }
    this.render();
  }

  /** 1006 → agent POST /api/v1/command/apps/action/stop {instance_id}. */
  private async stopAction(inst: string): Promise<void> {
    try {
      const r = await this.robot.request(STORE_API.STOP_ACTION, { instance_id: inst }, 15000);
      if (!replyOk(r)) throw replyErr(r);
      this.showMsg('Stop sent; the app hands control back to the robot.', 'info');
    } catch (e) {
      this.showMsg(`Stop action: ${describeError(e)}`, 'error');
    }
    this.clearPlaying(inst);
    this.render();
  }

  private clearPlaying(inst: string): void {
    const p = this.playing.get(inst);
    if (p) window.clearInterval(p.timer);
    this.playing.delete(inst);
  }

  private setBusy(id: string, label: string): void {
    const prev = this.busy.get(id);
    this.busy.set(id, { label, progress: prev?.progress ?? null });
    this.render();
  }

  private showMsg(text: string, kind: 'info' | 'ok' | 'error'): void {
    this.msgEl.textContent = text;
    this.msgEl.dataset.kind = kind;
    this.msgEl.style.display = text ? '' : 'none';
  }

  private actionBtn(label: string, kind: string, disabled: boolean, onClick: () => unknown): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = `unistore-btn ${kind}`.trim();
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener('click', () => { void onClick(); });
    return b;
  }

  private toolButton(label: string, svg: string, onClick: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'unistore-tool-btn';
    b.title = label;
    b.innerHTML = `${svg}<span>${label}</span>`;
    b.addEventListener('click', onClick);
    return b;
  }
}

/** RobotAppResult success: code "0" (the robot also sends a numeric 0);
 *  launcher replies may carry only status "success" / "accepted". */
function replyOk(r: StoreRobotReply): boolean {
  if (r.code !== undefined && r.code !== null && r.code !== '') return String(r.code) === '0';
  return r.status === 'success' || r.status === 'accepted';
}

function replyErr(r: StoreRobotReply): Error {
  return new Error(r.message || (r.data && typeof r.data.error === 'string' ? r.data.error : '') || `robot code ${r.code}`);
}

/** The single action of an app without an action list (see loadActions). */
const LEGACY_START_ACTION: StoreAction = { id: 1, name: 'Start', kind: 'combined' };

function actionLabel(a: StoreAction): string {
  const n = a.alias?.en || a.name || a.key || String(a.id);
  // Single clips carry generated names (vq_g1_<motion>_rollout_…): show the motion.
  const m = /^vq_g1_(.+?)_rollout/.exec(n);
  return m ? `${m[1]} (clip ${a.id})` : n;
}

/** command_id of an accepted agent command (data.command_id), if any. */
function commandId(r: StoreRobotReply): string | null {
  const id = (r.data as { command_id?: unknown } | undefined)?.command_id;
  return typeof id === 'string' && id ? id : null;
}

function isRunning(a: StoreApp): boolean {
  return a.running_status === 'running' || a.running_status === 'starting';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

function badge(text: string, kind: string): HTMLElement {
  const s = document.createElement('span');
  s.className = `unistore-badge ${kind}`;
  s.textContent = text;
  return s;
}

function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function safeGet(k: string): string | null {
  try { return localStorage.getItem(k); } catch { return null; }
}

function safeSet(k: string, v: string): void {
  try { localStorage.setItem(k, v); } catch { /* ignore */ }
}

/** Compare dotted versions numerically ("1.5.10" ≥ "1.5.6"). Non-numeric
 *  parts compare as 0, so "1.5.6-rc" counts as 1.5.6. */
export function versionAtLeast(have: string, need: string): boolean {
  const a = have.split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const b = need.split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

const RELOAD_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`;
const EXTERNAL_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
