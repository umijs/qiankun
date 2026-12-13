/**
 * In-place keep-alive container freezing and restoration.
 *
 * Strictly avoids `display: none` (resets scroll and destroys layout boxes) and
 * `width: 0; height: 0` (triggers `ResizeObserver(0x0)` collapse in charts/virtual lists).
 * Instead freezes the container offscreen with `content-visibility: hidden`, layout/style/paint
 * containment, preserved dimensions, `inert = true`, focus/selection & scroll snapshots, and
 * synchronized hiding of `[data-qk-portal="<app>"]` overlays mounted on `document.body`.
 */

const FROZEN_STYLE_PROPS = [
  'content-visibility',
  'contain',
  'position',
  'left',
  'top',
  'width',
  'height',
  'visibility',
  'pointer-events',
] as const;

type FrozenStyleProp = (typeof FROZEN_STYLE_PROPS)[number];

interface StyleSnapshotEntry {
  property: FrozenStyleProp;
  value: string;
  priority: string;
}

interface FocusSnapshot {
  element: WeakRef<HTMLElement>;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  selectionDirection?: 'forward' | 'backward' | 'none' | null;
}

interface ScrollSnapshot {
  element: WeakRef<Element>;
  scrollTop: number;
  scrollLeft: number;
}

interface PortalSnapshot {
  element: WeakRef<HTMLElement>;
  hidden: HTMLElement['hidden'];
  inert: boolean;
}

interface ContainerPauseSnapshot {
  styles: StyleSnapshotEntry[];
  inert: boolean;
  focus?: FocusSnapshot;
  scrolls: ScrollSnapshot[];
  portals: PortalSnapshot[];
}

const snapshots = new WeakMap<HTMLElement, ContainerPauseSnapshot>();

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function captureFocusSnapshot(container: HTMLElement): FocusSnapshot | undefined {
  const root = container.getRootNode();
  const active = root instanceof Document || root instanceof ShadowRoot ? root.activeElement : document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return undefined;

  const snapshot: FocusSnapshot = { element: new WeakRef(active) };
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    try {
      snapshot.selectionStart = active.selectionStart;
      snapshot.selectionEnd = active.selectionEnd;
      snapshot.selectionDirection = active.selectionDirection;
    } catch {
      // Non-selectable input types (e.g. number, checkbox) throw on selection access.
    }
  }
  try {
    active.blur();
  } catch {
    // Ignore blur errors on detached or non-interactive elements.
  }
  return snapshot;
}

function captureScrollSnapshots(container: HTMLElement): ScrollSnapshot[] {
  const scrolls: ScrollSnapshot[] = [];
  const record = (el: Element) => {
    if (el.scrollTop > 0 || el.scrollLeft > 0) {
      scrolls.push({ element: new WeakRef(el), scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });
    }
  };
  record(container);
  container.querySelectorAll('*').forEach(record);
  return scrolls;
}

function captureAndHidePortals(container: HTMLElement, appName: string): PortalSnapshot[] {
  const portals: PortalSnapshot[] = [];
  const body = container.ownerDocument.body;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- detached or early DOM environments may lack body
  if (!body) return portals;

  const selector = `[data-qk-portal="${escapeAttrValue(appName)}"]`;
  body.querySelectorAll<HTMLElement>(selector).forEach((portal) => {
    if (container.contains(portal)) return;
    portals.push({
      element: new WeakRef(portal),
      hidden: portal.hidden,
      inert: portal.inert,
    });
    portal.hidden = true;
    portal.inert = true;
  });
  return portals;
}

function restoreStylesAndPortals(container: HTMLElement, snapshot: ContainerPauseSnapshot): void {
  for (const { property, value, priority } of snapshot.styles) {
    if (value) {
      container.style.setProperty(property, value, priority);
    } else {
      container.style.removeProperty(property);
    }
  }
  container.inert = snapshot.inert;

  for (const portalSnap of snapshot.portals) {
    const portal = portalSnap.element.deref();
    if (!portal) continue;
    portal.hidden = portalSnap.hidden;
    portal.inert = portalSnap.inert;
  }
}

export function pauseKeepAliveContainer(container: HTMLElement, appName: string): void {
  if (snapshots.has(container)) return;

  const focus = captureFocusSnapshot(container);
  const scrolls = captureScrollSnapshots(container);
  const rect = container.getBoundingClientRect();
  const styles: StyleSnapshotEntry[] = FROZEN_STYLE_PROPS.map((property) => ({
    property,
    value: container.style.getPropertyValue(property),
    priority: container.style.getPropertyPriority(property),
  }));
  const inert = container.inert;

  container.style.setProperty('content-visibility', 'hidden');
  container.style.setProperty('contain', 'layout style paint');
  container.style.setProperty('position', 'fixed');
  container.style.setProperty('left', '-99999px');
  container.style.setProperty('top', '0');
  container.style.setProperty('visibility', 'hidden');
  container.style.setProperty('pointer-events', 'none');
  // Preserve current dimensions when non-zero so switching to position: fixed does not collapse
  // layout boxes to 0x0 and trigger ResizeObserver teardown in charts/virtual lists.
  if (rect.width > 0) {
    container.style.setProperty('width', `${rect.width}px`);
  }
  if (rect.height > 0) {
    container.style.setProperty('height', `${rect.height}px`);
  }
  container.inert = true;

  const portals = captureAndHidePortals(container, appName);
  snapshots.set(container, { styles, inert, focus, scrolls, portals });
}

export function resumeKeepAliveContainer(container: HTMLElement): void {
  const snapshot = snapshots.get(container);
  if (!snapshot) return;
  snapshots.delete(container);

  restoreStylesAndPortals(container, snapshot);

  for (const { element, scrollTop, scrollLeft } of snapshot.scrolls) {
    const el = element.deref();
    if (el && (el === container || container.contains(el))) {
      el.scrollTop = scrollTop;
      el.scrollLeft = scrollLeft;
    }
  }

  const focused = snapshot.focus?.element.deref();
  if (focused && focused.isConnected && container.contains(focused)) {
    try {
      focused.focus({ preventScroll: true });
    } catch {
      // Ignore focus failures on elements that became non-focusable.
    }
    if (
      (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) &&
      snapshot.focus?.selectionStart != null &&
      snapshot.focus.selectionEnd != null
    ) {
      try {
        focused.setSelectionRange(
          snapshot.focus.selectionStart,
          snapshot.focus.selectionEnd,
          snapshot.focus.selectionDirection ?? undefined,
        );
      } catch {
        // Ignore selection errors on non-selectable input types.
      }
    }
  }
}

export function cleanupKeepAliveContainer(container: HTMLElement): void {
  const snapshot = snapshots.get(container);
  if (!snapshot) return;
  snapshots.delete(container);
  restoreStylesAndPortals(container, snapshot);
}
