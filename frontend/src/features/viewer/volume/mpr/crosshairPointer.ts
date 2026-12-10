import type { Vec3 } from '@/api/types';
import type { MprOrientation } from './MprEngine';

export type WorldBounds = { min: Vec3; max: Vec3 };

/** The nearest point inside the box, axis by axis. */
export function clampToBounds(point: Vec3, bounds: WorldBounds): Vec3 {
  const clamp = (n: number) =>
    Math.min(bounds.max[n] ?? 0, Math.max(bounds.min[n] ?? 0, point[n] ?? 0));
  return [clamp(0), clamp(1), clamp(2)];
}

export interface CenterReporter {
  /** Emits when the point differs from the last emitted one by more than 1e-3 mm on any axis. */
  report(point: Vec3): void;
  /** Forgets the last value: the next report always emits (a new volume). */
  reset(): void;
}

const SAME_MM = 1e-3;

export function createCenterReporter(emit: (point: Vec3) => void): CenterReporter {
  let last: Vec3 | null = null;
  return {
    report(point) {
      if (last && point.every((v, n) => Math.abs(v - (last?.[n] ?? 0)) <= SAME_MM)) return;
      last = [point[0], point[1], point[2]];
      emit([point[0], point[1], point[2]]);
    },
    reset() {
      last = null;
    },
  };
}

export interface CrosshairPointerDeps {
  elements: Record<MprOrientation, HTMLElement>;
  /** The Crosshairs tool is selected and a volume is displayed. */
  enabled(): boolean;
  /** World point (LPS mm) under a client position in a view, or null. */
  toWorld(orientation: MprOrientation, clientX: number, clientY: number): Vec3 | null;
  bounds(): WorldBounds | null;
  /** Another tool is handling this press (an annotation handle or body). */
  busy(): boolean;
  /** A measurement handle or line is under this point, so Cornerstone will select or edit it. */
  onAnnotation(orientation: MprOrientation, clientX: number, clientY: number): boolean;
  move(point: Vec3): void;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
}

interface Pending {
  orientation: MprOrientation;
  x: number;
  y: number;
}

const ORIENTATIONS: readonly MprOrientation[] = ['axial', 'coronal', 'sagittal'];

/**
 * Moves the crosshair centre on a primary press and drag in a view: at most one move per frame,
 * to the latest point. A press that another tool is handling (a measurement handle) is left to it.
 * Returns the function that detaches every listener.
 */
export function attachCrosshairPointer(deps: CrosshairPointerDeps): () => void {
  let detached = false;
  let running: MprOrientation | null = null; // the view a press started in, while it is held
  let pending: Pending | null = null;
  let frame: number | null = null;

  const abandon = () => {
    running = null;
    pending = null;
    if (frame !== null) deps.cancelFrame(frame);
    frame = null;
  };

  const apply = () => {
    frame = null;
    const target = pending;
    pending = null;
    if (detached || !target || !deps.enabled() || deps.busy()) return;
    const bounds = deps.bounds();
    if (!bounds) return;
    const world = deps.toWorld(target.orientation, target.x, target.y);
    if (!world) return;
    deps.move(clampToBounds(world, bounds));
  };

  const schedule = (orientation: MprOrientation, event: PointerEvent) => {
    pending = { orientation, x: event.clientX, y: event.clientY };
    if (frame === null) frame = deps.requestFrame(apply);
  };

  const onDown = (orientation: MprOrientation) => (event: PointerEvent) => {
    if (!event.isPrimary) {
      abandon();
      return;
    }
    if (running || !deps.enabled()) return;
    if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
    // Cornerstone only starts its own press after a delay, so decide here, not from busy().
    if (deps.onAnnotation(orientation, event.clientX, event.clientY)) return;
    running = orientation;
    schedule(orientation, event);
  };

  const onMove = (event: PointerEvent) => {
    if (!running) return;
    if (!event.isPrimary) return;
    if ((event.buttons & 1) === 0) {
      running = null; // released outside the window: no pointerup reached the page
      return;
    }
    if (deps.busy()) {
      abandon();
      return;
    }
    schedule(running, event);
  };

  const onUp = () => {
    if (!running) return;
    if (deps.busy()) {
      abandon();
      return;
    }
    running = null; // a frame already asked for still applies the last point
  };

  const onCancel = () => abandon();

  const downs = ORIENTATIONS.map((o) => [deps.elements[o], onDown(o)] as const);
  for (const [element, handler] of downs) element.addEventListener('pointerdown', handler);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('blur', onCancel);

  return () => {
    detached = true;
    abandon();
    for (const [element, handler] of downs) element.removeEventListener('pointerdown', handler);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onCancel);
  };
}
