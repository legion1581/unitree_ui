/**
 * UniStore page — Unitree's shared app platform for the G1.
 *
 * Phase 1 (this file): embed the UniStore web portal in an iframe so it can be
 * browsed and used from the hub. The Explorer app's own UniStore menu (behind
 * its developer-mode toggle) shows "No Data" and sends the user to
 * appstore.unitree.com, which 302-redirects to unistore.unitree.com — so the
 * portal is the store as Unitree ships it today.
 *
 * What is known about the three hosts (probed 2026-12-19):
 *   - unistore.unitree.com  creator/user portal (SPA). Sends no X-Frame-Options
 *                           and no CSP, so an iframe is allowed.
 *   - appstore.unitree.com  302 → unistore.unitree.com.
 *   - appstore-api.unitree.com  data API the robot's on-board device_agent
 *                           syncs from (CQRS paths, Token/region headers).
 * All three sit behind Tencent EdgeOne. Its bot / rate protection answers
 * HTTP 567 ("请求已被站点的安全策略拦截") to headless browsers and to bursts of
 * requests from one IP, and the block lasts a while. A frame that shows that
 * page is the WAF, not this UI: wait, then reload or open the portal in its
 * own tab.
 *
 * Signing in inside the frame relies on the portal's cookies being usable in a
 * third-party context. If the login does not stick, "Open in new tab" signs in
 * first-party; the frame then picks up the session where the browser allows.
 *
 * Phase 2 (planned): a native catalog from appstore-api through the server
 * proxy plus Install / Start / Stop on the connected G1's device_agent.
 */
export const UNISTORE_URL = 'https://unistore.unitree.com/';

/** Requirements from the UniStore announcement shown on the portal. */
export const UNISTORE_MIN_EXPLORER_APP = '2.3.0';
export const UNISTORE_MIN_G1_OTA = '1.5.6';

export class UnistorePage {
  private container: HTMLElement;
  private frame: HTMLIFrameElement;
  private status: HTMLElement;
  private req!: HTMLElement;
  private loadTimer: number | null = null;

  constructor(parent: HTMLElement, onBack: () => void, opts: { firmware?: string | null } = {}) {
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
    tools.appendChild(this.toolButton('Open in new tab', EXTERNAL_SVG, () => {
      window.open(UNISTORE_URL, '_blank', 'noopener');
    }));
    header.appendChild(tools);
    this.container.appendChild(header);

    // ── Info strip: requirements + load state ───────────────────────────
    const strip = document.createElement('div');
    strip.className = 'unistore-strip';
    this.req = document.createElement('span');
    this.req.className = 'unistore-req';
    strip.appendChild(this.req);
    this.setFirmware(opts.firmware ?? null);
    this.status = document.createElement('span');
    this.status.className = 'unistore-status';
    strip.appendChild(this.status);
    this.container.appendChild(strip);

    // ── Portal frame ────────────────────────────────────────────────────
    const body = document.createElement('div');
    body.className = 'unistore-body';
    this.frame = document.createElement('iframe');
    this.frame.className = 'unistore-frame';
    this.frame.title = 'UniStore';
    // No sandbox: the portal is a full SPA that needs scripts, its own
    // storage and pop-ups for sign-in.
    this.frame.allow = 'clipboard-read; clipboard-write; fullscreen';
    this.frame.addEventListener('load', () => this.onFrameLoad());
    body.appendChild(this.frame);
    this.container.appendChild(body);

    parent.appendChild(this.container);
    this.reload();
  }

  /** Show the robot's package version against the UniStore minimum. Called
   *  again when get_whole_packet_version.sh answers after the page opened. */
  setFirmware(firmware: string | null): void {
    const fw = firmware?.trim();
    const fwOk = fw ? versionAtLeast(fw, UNISTORE_MIN_G1_OTA) : null;
    this.req.innerHTML =
      `Needs G1 OTA ≥ ${UNISTORE_MIN_G1_OTA}` +
      (fw ? ` <b class="${fwOk ? 'ok' : 'bad'}">(robot: ${escapeHtml(fw)})</b>` : '') +
      ` · Explorer app ≥ ${UNISTORE_MIN_EXPLORER_APP}`;
  }

  destroy(): void {
    this.clearLoadTimer();
    this.container.remove();
  }

  /** (Re)load the portal. A cache-busting query is not added: the portal's
   *  SPA routes on the path, and EdgeOne treats odd query strings as noise. */
  reload(): void {
    this.setStatus('Loading…', 'pending');
    this.clearLoadTimer();
    // The frame's load event fires for any response, including EdgeOne's 567
    // page, and a cross-origin frame can't be inspected — so only a load that
    // never arrives is detectable.
    this.loadTimer = window.setTimeout(() => {
      this.setStatus('Still loading — the portal may be slow or blocked. Try "Open in new tab".', 'warn');
    }, 20000);
    this.frame.src = 'about:blank';
    // Next tick, so a reload of the same URL actually navigates.
    window.setTimeout(() => { this.frame.src = UNISTORE_URL; }, 0);
  }

  private onFrameLoad(): void {
    if (this.frame.src === 'about:blank' || this.frame.src === '') return;
    this.clearLoadTimer();
    this.setStatus('If the frame says "请求已被拦截" (567), that is Unitree\'s firewall — wait a few minutes, then Reload.', 'hint');
  }

  private setStatus(text: string, kind: 'pending' | 'warn' | 'hint'): void {
    this.status.textContent = text;
    this.status.dataset.kind = kind;
  }

  private clearLoadTimer(): void {
    if (this.loadTimer !== null) {
      window.clearTimeout(this.loadTimer);
      this.loadTimer = null;
    }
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
