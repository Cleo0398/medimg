import { useEffect } from 'react';
import type { Vec3 } from '@/api/types';
import type { Bounds } from '@/features/viewer/lib/clipping';
import type { VolumeBackends } from '@/features/viewer/volume/backends';
import type { MeshSceneProps } from '@/features/viewer/volume/mesh/MeshScene.types';
import type {
  MprAnnotationChange,
  MprAnnotationInput,
  MprEngine,
  MprEngineEvents,
  MprLabelmap,
  MprOrientation,
  MprTool,
  VolumeStats,
} from '@/features/viewer/volume/mpr/MprEngine';
import type { CtWindow } from '@/features/viewer/lib/ctWindow';
import type { Rgba } from '@/features/viewer/volume/structures';

/** In-memory MPR engine: records what the view asked for (jsdom has no WebGL). */
export class FakeMprEngine implements MprEngine {
  readonly loads: string[] = [];
  readonly labelmaps: Array<MprLabelmap | null> = [];
  readonly styles: Array<{ colorLut: Rgba[]; hidden: number[] }> = [];
  readonly windows: CtWindow[] = [];
  readonly tools: MprTool[] = [];
  readonly jumps: Vec3[] = [];
  readonly opacities: number[] = [];
  readonly scrolls: Array<[string, number]> = [];
  /** Every list given to `setAnnotations`, in order. */
  readonly annotationSets: Array<readonly MprAnnotationInput[]> = [];
  readonly selections: Array<string | null> = [];
  readonly captures: MprOrientation[] = [];
  resets = 0;
  destroyed = 0;
  failLoad = false;
  /** Rejects every load of a link it answers `true` for; off by default. */
  refuses: (url: string) => boolean = () => false;
  /** Rejects every labelmap load of a link it answers `true` for; off by default. */
  refusesLabelmap: (url: string) => boolean = () => false;
  /** Holds every labelmap load until `releaseLabelmap()`; off by default. */
  holdLabelmap = false;
  private heldLabelmaps: Array<() => void> = [];
  /** Holds every load until `releaseLoad()` (the centre is still reported at once). */
  holdLoad = false;
  /** The crosshair centre the engine reports for every volume it loads (LPS mm). */
  center: Vec3 = [1.5, -2, -320.25];
  private held: Array<() => void> = [];
  /** Voxel range reported for every loaded volume (CT-like by default). */
  range: [number, number] = [-1024, 3071];
  readonly events: MprEngineEvents;

  constructor(events: MprEngineEvents) {
    this.events = events;
  }

  loadVolume(url: string): Promise<VolumeStats> {
    this.loads.push(url);
    if (this.refuses(url)) return Promise.reject(new Error('load refused'));
    if (this.failLoad) {
      this.failLoad = false;
      return Promise.reject(new Error('load failed'));
    }
    // The real engine reports the initial centre before the load resolves.
    this.events.onCrosshairChange?.(this.center);
    if (!this.holdLoad) return Promise.resolve({ range: this.range });
    return new Promise((resolve) => {
      this.held.push(() => resolve({ range: this.range }));
    });
  }
  /** Lets the held loads resolve. */
  releaseLoad(): void {
    this.holdLoad = false;
    this.held.splice(0).forEach((resolve) => resolve());
  }
  setLabelmap(labelmap: MprLabelmap | null): Promise<void> {
    this.labelmaps.push(labelmap);
    const refused = labelmap !== null && this.refusesLabelmap(labelmap.url);
    if (!this.holdLabelmap) {
      return refused ? Promise.reject(new Error('labelmap refused')) : Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      this.heldLabelmaps.push(() => (refused ? reject(new Error('labelmap refused')) : resolve()));
    });
  }
  /** Lets the held labelmap loads settle. */
  releaseLabelmap(): void {
    this.holdLabelmap = false;
    this.heldLabelmaps.splice(0).forEach((settle) => settle());
  }
  styleLabelmap(colorLut: Rgba[], hidden: number[]): void {
    this.styles.push({ colorLut, hidden });
  }
  setLabelmapOpacity(opacity: number): void {
    this.opacities.push(opacity);
  }
  setWindow(window: CtWindow): void {
    this.windows.push(window);
  }
  setTool(tool: MprTool): void {
    this.tools.push(tool);
  }
  jumpTo(point: Vec3): void {
    this.jumps.push(point);
    this.events.onCrosshairChange?.(point);
  }
  scroll(orientation: string, delta: number): void {
    this.scrolls.push([orientation, delta]);
  }
  reset(): void {
    this.resets += 1;
  }
  setAnnotations(annotations: readonly MprAnnotationInput[]): void {
    this.annotationSets.push(annotations);
  }
  selectAnnotation(uid: string | null): void {
    this.selections.push(uid);
  }
  capture(orientation: MprOrientation): Promise<Blob | null> {
    this.captures.push(orientation);
    return Promise.resolve(new Blob([`png of ${orientation}`], { type: 'image/png' }));
  }
  /** What the engine shows now (the last list it was given). */
  get annotations(): readonly MprAnnotationInput[] {
    return this.annotationSets[this.annotationSets.length - 1] ?? [];
  }
  /** Simulates the user finishing a drawing or an edit in a view. */
  emitAnnotationChange(change: MprAnnotationChange): void {
    this.events.onAnnotationChange?.(change);
  }
  /** Simulates a click or a drag in a view moving the crosshair. */
  emitCrosshair(point: Vec3): void {
    this.events.onCrosshairChange?.(point);
  }
  /** Simulates the user clicking a measurement in a view. */
  emitAnnotationSelect(uid: string | null): void {
    this.events.onAnnotationSelect?.(uid);
  }
  resize(): void {}
  destroy(): void {
    this.destroyed += 1;
  }
}

export const FAKE_BOUNDS: Bounds = { min: [-120.2, -40, -470.5], max: [110.7, 90.3, -380] };

/** Stand-in for the react-three-fiber scene: reports bounds and exposes one pick button each. */
function FakeMeshScene({ structures, clipPlanes, onBoundsChange, onPick }: MeshSceneProps) {
  useEffect(() => {
    onBoundsChange(FAKE_BOUNDS);
  }, [onBoundsChange]);
  return (
    <div data-testid="fake-scene" data-planes={JSON.stringify(clipPlanes)}>
      {structures.map((s) => (
        <button
          key={s.label}
          type="button"
          data-visible={s.visible}
          data-color={s.color}
          data-opacity={s.opacity}
          onClick={() => onPick(s.label)}
        >
          {`mesh ${s.label}`}
        </button>
      ))}
    </div>
  );
}

export function createFakeBackends({
  failFirstLoad = false,
  holdLoad = false,
  range,
  refuses,
  refusesLabelmap,
}: {
  failFirstLoad?: boolean;
  holdLoad?: boolean;
  range?: [number, number];
  refuses?: (url: string) => boolean;
  refusesLabelmap?: (url: string) => boolean;
} = {}) {
  const engines: FakeMprEngine[] = [];
  let next: { center?: Vec3 } | null = null;
  const backends: VolumeBackends = {
    loadMprEngine: () =>
      Promise.resolve((_elements, events) => {
        const engine = new FakeMprEngine(events);
        engine.failLoad = failFirstLoad;
        engine.holdLoad = holdLoad;
        if (next) {
          // The next engine only: a second study that loads slowly, with its own centre.
          engine.holdLoad = true;
          if (next.center) engine.center = next.center;
          next = null;
        }
        if (range) engine.range = range;
        if (refuses) engine.refuses = refuses;
        if (refusesLabelmap) engine.refusesLabelmap = refusesLabelmap;
        engines.push(engine);
        return engine;
      }),
    MeshScene: FakeMeshScene,
  };
  /** The next engine created holds its load until `releaseLoad()`, and reports `center`. */
  const holdNext = (center?: Vec3) => {
    next = { center };
  };
  return { backends, engines, holdNext };
}
