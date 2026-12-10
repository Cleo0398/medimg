import { fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Vec3 } from '@/api/types';
import {
  attachCrosshairPointer,
  clampToBounds,
  createCenterReporter,
  type CrosshairPointerDeps,
  type WorldBounds,
} from './crosshairPointer';
import { MPR_ORIENTATIONS, type MprOrientation } from './MprEngine';

const BOUNDS: WorldBounds = { min: [-100, -50, -20], max: [100, 50, 20] };

/** A view is 200 x 100 px at the page origin; the world is mapped linearly per orientation. */
function setup(overrides: Partial<CrosshairPointerDeps> = {}) {
  const elements = {} as Record<MprOrientation, HTMLElement>;
  for (const o of MPR_ORIENTATIONS) {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => new DOMRect(0, 0, 200, 100);
    document.body.append(el);
    elements[o] = el;
  }
  const frames: Array<() => void> = [];
  const canceled: number[] = [];
  const moves: Vec3[] = [];
  const state = {
    enabled: true,
    busy: false,
    annotation: false,
    bounds: BOUNDS as WorldBounds | null,
  };
  const worldCalls: Array<[MprOrientation, number, number]> = [];
  const deps: CrosshairPointerDeps = {
    elements,
    enabled: () => state.enabled,
    toWorld: (orientation, x, y) => {
      worldCalls.push([orientation, x, y]);
      // axial: x, y in the plane; the third axis is fixed at 0
      return orientation === 'axial' ? [x - 100, y - 50, 0] : [x - 100, 0, 50 - y];
    },
    bounds: () => state.bounds,
    busy: () => state.busy,
    onAnnotation: () => state.annotation,
    move: (point) => moves.push(point),
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: (id) => canceled.push(id),
    ...overrides,
  };
  const detach = attachCrosshairPointer(deps);
  const flush = () => {
    const pending = frames.splice(0);
    pending.forEach((run) => run());
  };
  return { elements, state, moves, frames, canceled, worldCalls, detach, flush };
}

const primary = { button: 0, isPrimary: true, buttons: 1 };

let cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup.forEach((run) => run());
  cleanup = [];
  document.body.replaceChildren();
});

function start(overrides: Partial<CrosshairPointerDeps> = {}) {
  const s = setup(overrides);
  cleanup.push(s.detach);
  return s;
}

describe('crosshairPointer', () => {
  it('moves the centre to the clicked point on a primary click with the crosshairs tool', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerUp(window, { ...primary, clientX: 150, clientY: 70 });
    expect(s.moves).toEqual([]);
    s.flush();
    expect(s.moves).toEqual([[50, 20, 0]]);
  });

  it('does nothing while the view is loading, after an error or after destroy', () => {
    // enabled() is false until the volume is displayed, and again after a failure or a destroy.
    const loading = start();
    loading.state.enabled = false;
    fireEvent.pointerDown(loading.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    loading.flush();
    expect(loading.moves).toEqual([]);
    expect(loading.frames).toEqual([]);

    // The view turns unusable between the press and the frame: nothing moves.
    const failing = start();
    fireEvent.pointerDown(failing.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    failing.state.enabled = false;
    failing.flush();
    expect(failing.moves).toEqual([]);

    const destroyed = start();
    fireEvent.pointerDown(destroyed.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    destroyed.detach();
    destroyed.flush();
    fireEvent.pointerDown(destroyed.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    destroyed.flush();
    expect(destroyed.moves).toEqual([]);
  });

  it('does nothing when another tool is selected', () => {
    const s = start();
    s.state.enabled = false;
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('ignores the secondary and middle buttons and a ctrl or meta click', () => {
    const s = start();
    const at = { clientX: 150, clientY: 70 };
    fireEvent.pointerDown(s.elements.axial, { ...at, button: 2, isPrimary: true });
    fireEvent.pointerUp(window, primary);
    fireEvent.pointerDown(s.elements.axial, { ...at, button: 1, isPrimary: true });
    fireEvent.pointerUp(window, primary);
    fireEvent.pointerDown(s.elements.axial, { ...at, ...primary, ctrlKey: true });
    fireEvent.pointerUp(window, primary);
    fireEvent.pointerDown(s.elements.axial, { ...at, ...primary, metaKey: true });
    fireEvent.pointerUp(window, primary);
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('clamps a click outside the volume to its bounds', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 500, clientY: -300 });
    fireEvent.pointerUp(window, primary);
    s.flush();
    expect(s.moves).toEqual([[100, -50, 0]]);
  });

  it('moves once per frame while dragging, to the latest point', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 100, clientY: 50 });
    fireEvent.pointerMove(window, { ...primary, clientX: 110, clientY: 50 });
    fireEvent.pointerMove(window, { ...primary, clientX: 120, clientY: 50 });
    fireEvent.pointerMove(window, { ...primary, clientX: 130, clientY: 60 });
    expect(s.frames).toHaveLength(1);
    s.flush();
    expect(s.moves).toEqual([[30, 10, 0]]);
    fireEvent.pointerMove(window, { ...primary, clientX: 140, clientY: 60 });
    s.flush();
    expect(s.moves).toEqual([
      [30, 10, 0],
      [40, 10, 0],
    ]);
    fireEvent.pointerUp(window, primary);
    fireEvent.pointerMove(window, { ...primary, clientX: 10, clientY: 10 });
    s.flush();
    expect(s.moves).toHaveLength(2);
  });

  it('keeps mapping a drag through the view it started in', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.coronal, { ...primary, clientX: 100, clientY: 50 });
    fireEvent.pointerMove(s.elements.axial, { ...primary, clientX: 120, clientY: 30 });
    s.flush();
    expect(s.worldCalls).toEqual([['coronal', 120, 30]]);
    expect(s.moves).toEqual([[20, 0, 20]]);
  });

  it('does not move when another tool is handling the press', () => {
    const s = start();
    s.state.busy = true;
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('does not start on a press over a measurement, even if no tool has taken the press yet', () => {
    const s = start();
    s.state.annotation = true; // a handle or line is under the pointer; the tool has not reacted yet
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    expect(s.state.busy).toBe(false);
    s.flush(); // a frame runs between the press and the release
    fireEvent.pointerUp(window, primary);
    s.flush();
    expect(s.moves).toEqual([]);
    // The next press, away from any measurement, works.
    s.state.annotation = false;
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    s.flush();
    expect(s.moves).toEqual([[50, 20, 0]]);
  });

  it('stops when another tool takes the press during a drag', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    s.state.busy = true;
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    s.state.busy = false;
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('ends the gesture when a move arrives with no button held', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70, buttons: 1 });
    s.flush();
    expect(s.moves).toHaveLength(1);
    // The button was released outside the window: no pointerup reached the page.
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70, buttons: 0 });
    s.flush();
    expect(s.moves).toHaveLength(1);
    fireEvent.pointerMove(window, { ...primary, clientX: 170, clientY: 70, buttons: 0 });
    s.flush();
    expect(s.moves).toHaveLength(1);
    // The next press starts a new gesture.
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 120, clientY: 50, buttons: 1 });
    s.flush();
    expect(s.moves.at(-1)).toEqual([20, 0, 0]);
  });

  it('abandons the gesture when the window loses focus', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70, buttons: 1 });
    fireEvent.blur(window);
    s.flush();
    expect(s.moves).toEqual([]);
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70, buttons: 1 });
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('stops on pointercancel and on a second pointer', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerCancel(window, primary);
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70 });
    s.flush();
    expect(s.moves).toEqual([]); // a cancelled gesture moves nothing, not even its pending frame
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 120, clientY: 50 });
    fireEvent.pointerDown(s.elements.axial, {
      button: 0,
      isPrimary: false,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(window, { ...primary, clientX: 130, clientY: 50 });
    s.flush();
    expect(s.moves).toEqual([]);
  });

  it('does nothing without bounds or a world point', () => {
    const noBounds = start();
    noBounds.state.bounds = null;
    fireEvent.pointerDown(noBounds.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    noBounds.flush();
    expect(noBounds.moves).toEqual([]);

    const noPoint = start({ toWorld: () => null });
    fireEvent.pointerDown(noPoint.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    fireEvent.pointerUp(window, primary);
    noPoint.flush();
    expect(noPoint.moves).toEqual([]);
  });

  it('detaches every listener and cancels the pending frame', () => {
    const s = start();
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    expect(s.frames).toHaveLength(1);
    s.detach();
    expect(s.canceled).toHaveLength(1);
    fireEvent.pointerMove(window, { ...primary, clientX: 160, clientY: 70 });
    fireEvent.pointerDown(s.elements.axial, { ...primary, clientX: 150, clientY: 70 });
    expect(s.frames).toHaveLength(1);
    s.flush(); // a frame that fires after detach moves nothing
    expect(s.moves).toEqual([]);
  });

  it('createCenterReporter emits the first value, skips repeats within 1e-3 mm, and emits again after reset', () => {
    const seen: Vec3[] = [];
    const reporter = createCenterReporter((p) => seen.push(p));
    reporter.report([1, 2, 3]);
    reporter.report([1.0005, 2, 3]);
    reporter.report([1, 2, 3.01]);
    expect(seen).toEqual([
      [1, 2, 3],
      [1, 2, 3.01],
    ]);
    reporter.reset();
    reporter.report([1, 2, 3.01]);
    expect(seen).toHaveLength(3);
  });

  it('clampToBounds keeps inside points and clamps each axis', () => {
    expect(clampToBounds([1, 2, 3], BOUNDS)).toEqual([1, 2, 3]);
    expect(clampToBounds([-500, 0, 99], BOUNDS)).toEqual([-100, 0, 20]);
    expect(clampToBounds([500, -9, -99], BOUNDS)).toEqual([100, -9, -20]);
  });
});
