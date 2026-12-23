/** An actor of a view as Cornerstone lists it; a labelmap actor carries the UID of its layer. */
export interface ViewActor {
  uid: string;
  representationUID?: unknown;
}

/** Uids of the labelmap actors that repeat a layer already in the view; the first of each is kept. */
export function repeatedLabelmapActors(actors: readonly ViewActor[], prefix: string): string[] {
  const seen = new Set<string>();
  const repeats: string[] = [];
  for (const actor of actors) {
    const layer = actor.representationUID;
    if (typeof layer !== 'string' || !layer.startsWith(prefix)) continue;
    if (seen.has(layer)) repeats.push(actor.uid);
    else seen.add(layer);
  }
  return repeats;
}

export interface LabelmapLayerGuardDeps {
  target: EventTarget;
  /** Sent after a view has drawn a segmentation, with `{ viewportId, segmentationId }` as detail. */
  eventName: string;
  segmentationId: string;
  /** Start of the representation UID of this segmentation's labelmap actors. */
  prefix: string;
  viewportIds: readonly string[];
  viewport: (id: string) =>
    | {
        getActors(): readonly ViewActor[];
        removeActors(uids: string[]): void;
        render(): void;
      }
    | undefined;
}

/** Removes repeated labelmap actors after each render of one of the views; returns the detach. */
export function keepOneLabelmapLayer(deps: LabelmapLayerGuardDeps): () => void {
  const onRendered = (event: Event) => {
    const detail = (event as CustomEvent<{ viewportId?: string; segmentationId?: string }>).detail;
    if (detail?.segmentationId !== deps.segmentationId) return;
    if (!detail.viewportId || !deps.viewportIds.includes(detail.viewportId)) return;
    const viewport = deps.viewport(detail.viewportId);
    if (!viewport) return;
    const repeats = repeatedLabelmapActors(viewport.getActors(), deps.prefix);
    if (repeats.length === 0) return;
    viewport.removeActors(repeats);
    viewport.render();
  };
  deps.target.addEventListener(deps.eventName, onRendered);
  return () => deps.target.removeEventListener(deps.eventName, onRendered);
}
