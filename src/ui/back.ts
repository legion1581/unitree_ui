/**
 * Android's Back button (also a TV remote's). MainActivity calls
 * `window.unitreeBack()`: true = handled here, false = nothing left to go back
 * to, so Android puts the app in the background.
 *
 * Every screen already has an on-screen way back, so Back presses that one and
 * keeps its clean-up: stopping a recording, leaving a SLAM mode and so on.
 */

declare global {
  interface Window { unitreeBack?: () => boolean }
}

/** Dialogs: press Cancel, or the only button of a plain message. */
const DIALOGS = '.settings-modal-overlay, .mapping-modal-overlay, .teach-modal-overlay, .aud-modal-overlay, .bb-overlay, .aes-key-overlay';
const DIALOG_CANCEL = '.settings-modal-btn-secondary, .mapping-modal-cancel, .teach-modal-cancel, .aud-modal-cancel, .aes-key-cancel, .bb-dlg-btns button:not(.primary)';

/** Small popups that close on a press anywhere else. */
const POPUPS = '.action-popup, .slider-popup, .source-picker, .nav-temp-popover, .errors-popover';

/** Ways back, innermost first. A disabled one means the page is busy: stay. */
const BACK_BUTTONS = [
  '.settings-drawer-overlay.open .settings-drawer-close',
  '#acct-del-cancel',
  '.acct-back-link',
  '.calib-flow-back',
  '.page-back-btn',
  '.conn-back-link',
  '.nav-bar .back-btn',
];

const DISCONNECT_WINDOW_MS = 2500;
let disconnectArmed: HTMLElement | null = null;

function visible(selector: string, root: ParentNode = document): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter((el) => el.checkVisibility()).pop();
}

function goBack(): boolean {
  const dialog = visible(DIALOGS);
  if (dialog) {
    (visible(DIALOG_CANCEL, dialog) ?? visible('button', dialog))?.click();
    return true;
  }

  if (visible(POPUPS)) {
    // Some of them listen for the press, some for the click.
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    document.body.click();
    return true;
  }

  for (const selector of BACK_BUTTONS) {
    const button = visible(selector);
    if (button) { button.click(); return true; }
  }

  // The hub's only way back drops the connection, so ask for a second press.
  const disconnect = visible('.hub-btn-disconnect');
  if (disconnect) {
    if (disconnectArmed?.isConnected) {
      disconnectArmed.remove();
      disconnect.click();
    } else {
      showDisconnectHint();
    }
    return true;
  }
  return false;
}

function showDisconnectHint(): void {
  const hint = document.createElement('div');
  hint.className = 'back-hint';
  hint.textContent = 'Press Back again to disconnect';
  document.body.appendChild(hint);
  disconnectArmed = hint;
  setTimeout(() => hint.remove(), DISCONNECT_WINDOW_MS);
}

export function installBackButton(): void {
  window.unitreeBack = goBack;
}
