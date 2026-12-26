/**
 * Arrow-key navigation, for TV remotes and keyboards. Arrows move the focus to
 * the nearest control in that direction, Enter presses it. Off until the first
 * arrow key, so mouse and touch use never sees it.
 */

const NATIVE = 'button, a[href], input, select, textarea, [tabindex], [role=button]';
const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

/** What the user sees of a control: toggles hide their checkbox inside a styled label. */
function box(el: HTMLElement): HTMLElement {
  return (el instanceof HTMLInputElement && el.type === 'checkbox' && el.closest('label')) || el;
}

function isVisible(el: HTMLElement, r: DOMRect): boolean {
  if (r.width < 4 || r.height < 4) return false;
  return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
}

/** Something else is drawn over it, e.g. a dialog. Off-screen counts as reachable: focus scrolls to it. */
function isCovered(el: HTMLElement, r: DOMRect): boolean {
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
  const top = document.elementFromPoint(x, y);
  return !!top && !el.contains(top) && !top.contains(el);
}

/** Native controls plus the many plain elements with a click handler, which all have a pointer cursor. */
function controls(): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
    if (el.matches(NATIVE)) { out.push(el); continue; }
    if (el instanceof SVGElement || el.closest('button, a[href], label')) continue;
    if (getComputedStyle(el).cursor !== 'pointer') continue;
    // The cursor is inherited; only the outermost element is the control.
    if (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') continue;
    out.push(el);
  }
  return out;
}

function next(from: DOMRect | null, [dx, dy]: [number, number], current: Element | null): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const el of controls()) {
    if (el === current) continue;
    const shown = box(el);
    const r = shown.getBoundingClientRect();
    if ((el as HTMLButtonElement).disabled || !isVisible(shown, r)) continue;
    let score: number;
    if (!from) {
      score = r.top * 4 + r.left;
    } else {
      // Distance between facing edges, plus a penalty for being off to the side.
      const along = dx ? (dx > 0 ? r.left - from.right : from.left - r.right) : (dy > 0 ? r.top - from.bottom : from.top - r.bottom);
      const ahead = dx
        ? (r.left + r.right - from.left - from.right) * dx
        : (r.top + r.bottom - from.top - from.bottom) * dy;
      if (ahead <= 1 || along < -Math.min(dx ? from.width : from.height, dx ? r.width : r.height) / 2) continue;
      const aside = dx
        ? Math.max(0, r.top - from.bottom, from.top - r.bottom)
        : Math.max(0, r.left - from.right, from.left - r.right);
      const centre = dx ? Math.abs(r.top + r.bottom - from.top - from.bottom) : Math.abs(r.left + r.right - from.left - from.right);
      score = Math.max(0, along) + aside * 3 + centre * 0.1;
    }
    if (score < bestScore && !isCovered(shown, r)) { best = el; bestScore = score; }
  }
  return best;
}

/** Inputs that use this arrow key themselves. */
function keepsArrow(el: Element | null, dx: number): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLSelectElement) return false;
  if (!(el instanceof HTMLInputElement)) return false;
  if (['checkbox', 'button', 'file'].includes(el.type)) return false;
  if (dx === 0) return false;
  if (el.selectionStart === null) return true; // slider, number
  // Text: only while the cursor can still move that way.
  return dx > 0 ? el.selectionEnd! < el.value.length : el.selectionStart > 0;
}

export function installFocusNav(): void {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
    const active = document.activeElement === document.body ? null : document.activeElement as HTMLElement | null;

    const dir = ARROWS[e.key];
    if (dir) {
      if (keepsArrow(active, dir[0])) return;
      const target = next(active ? box(active).getBoundingClientRect() : null, dir, active);
      e.preventDefault();
      if (!target) return;
      if (!target.matches(NATIVE)) target.tabIndex = -1;
      target.focus();
      box(target).scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }

    // Other native controls handle Enter themselves.
    if (e.key === 'Enter' && active && !active.matches('button, a[href], input:not([type=checkbox]), select, textarea')) {
      e.preventDefault();
      active.click();
    }
  });
}
